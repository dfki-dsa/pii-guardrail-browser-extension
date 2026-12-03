import { parseWholeText, rebuildWholeText } from './txt-codec';
import type {
  EquivalenceResult,
  ParsedDocument,
  RebuildResult,
  Segment,
  SegmentReplacement,
} from './types';

interface JsonLex {
  segments: Segment[];
  /**
   * One character per token: `{ } [ ] , :` for structure, `k` key, `s` string,
   * `n` number, `t` / `f` / `z` for true / false / null. Two documents with the
   * same shape have the same paths and the same value types.
   */
  shape: string[];
  error?: string;
}

/** What the lexer may read next. */
const State = {
  Value: 0,
  ArrayFirst: 1,
  ObjectFirst: 2,
  Key: 3,
  Colon: 4,
  AfterValue: 5,
  Done: 6,
} as const;

const OBJECT = 0;
const ARRAY = 1;

const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

function isHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

/**
 * End index (exclusive) of the string token that opens at `start`, or -1 if
 * it is not a valid JSON string. `escaped` reports whether it holds a
 * backslash and so needs decoding.
 */
function scanString(source: string, start: number): { end: number; escaped: boolean } {
  const length = source.length;
  let escaped = false;
  let i = start + 1;

  while (i < length) {
    const code = source.charCodeAt(i);
    if (code === 0x22 /* " */) return { end: i + 1, escaped };
    if (code < 0x20) return { end: -1, escaped };
    if (code !== 0x5c /* \ */) {
      i++;
      continue;
    }

    escaped = true;
    const next = source.charCodeAt(i + 1);
    if (next === 0x75 /* u */) {
      for (let k = 2; k <= 5; k++) {
        if (!isHexDigit(source.charCodeAt(i + k))) return { end: -1, escaped };
      }
      i += 6;
    } else if ('"\\/bfnrt'.includes(source.charAt(i + 1)) && i + 1 < length) {
      i += 2;
    } else {
      return { end: -1, escaped };
    }
  }

  return { end: -1, escaped };
}

/**
 * Tokenise a JSON document with an explicit stack: no recursion, so nesting
 * depth costs memory in proportion and cannot exhaust the call stack. Nothing
 * is parsed into values. Whitespace, escape sequences, key order, duplicate
 * keys and the digits of every number stay in the source, untouched.
 */
function lexJson(source: string): JsonLex {
  const segments: Segment[] = [];
  const shape: string[] = [];
  const kinds: number[] = [];
  const containers: number[] = [];
  const length = source.length;
  let nextObjectId = 0;
  let state: number = State.Value;
  let record = 0;
  let pendingKey: Segment | null = null;
  let i = 0;

  const fail = (message: string): JsonLex => ({
    segments,
    shape,
    error: `${message} at character ${i + 1}`,
  });
  const inArray = (): boolean => kinds.length > 0 && kinds[kinds.length - 1] === ARRAY;
  const valueDone = (): void => {
    state = kinds.length === 0 ? State.Done : State.AfterValue;
  };
  const close = (): void => {
    kinds.pop();
    containers.pop();
    record++;
    valueDone();
  };

  for (;;) {
    while (i < length) {
      const code = source.charCodeAt(i);
      if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) break;
      i++;
    }
    if (i >= length) break;

    const char = source.charAt(i);

    switch (state) {
      case State.Done:
        return fail('Unexpected content after the JSON value');

      case State.Colon:
        if (char !== ':') return fail('Expected ":"');
        shape.push(':');
        i++;
        state = State.Value;
        continue;

      case State.AfterValue:
        if (char === ',') {
          shape.push(',');
          i++;
          state = inArray() ? State.Value : State.Key;
          continue;
        }
        if ((char === ']' && inArray()) || (char === '}' && !inArray())) {
          shape.push(char);
          i++;
          close();
          continue;
        }
        return fail('Expected "," or a closing bracket');

      case State.ObjectFirst:
      case State.Key: {
        if (char === '}' && state === State.ObjectFirst) {
          shape.push('}');
          i++;
          close();
          continue;
        }
        if (char !== '"') return fail('Expected a property name');
        const { end, escaped } = scanString(source, i);
        if (end === -1) return fail('Invalid string');
        const raw = source.slice(i, end);
        pendingKey = {
          index: segments.length,
          start: i,
          end,
          value: escaped ? (JSON.parse(raw) as string) : raw.slice(1, -1),
          role: 'key',
          valueKind: 'string',
          record,
          container: containers[containers.length - 1],
          shapeIndex: shape.length,
        };
        segments.push(pendingKey);
        shape.push('k');
        i = end;
        state = State.Colon;
        continue;
      }

      case State.ArrayFirst:
        if (char === ']') {
          shape.push(']');
          i++;
          close();
          continue;
        }
      // An array that is not empty starts with a value.
      // falls through
      case State.Value: {
        const key = pendingKey;
        pendingKey = null;

        if (char === '{' || char === '[') {
          shape.push(char);
          kinds.push(char === '{' ? OBJECT : ARRAY);
          containers.push(char === '{' ? nextObjectId++ : -1);
          record++;
          i++;
          state = char === '{' ? State.ObjectFirst : State.ArrayFirst;
          continue;
        }

        if (char === '"') {
          const { end, escaped } = scanString(source, i);
          if (end === -1) return fail('Invalid string');
          const raw = source.slice(i, end);
          if (key) key.joinNext = true;
          segments.push({
            index: segments.length,
            start: i,
            end,
            value: escaped ? (JSON.parse(raw) as string) : raw.slice(1, -1),
            role: 'value',
            valueKind: 'string',
            record,
            shapeIndex: shape.length,
          });
          shape.push('s');
          i = end;
        } else if (char === '-' || (char >= '0' && char <= '9')) {
          NUMBER.lastIndex = i;
          const match = NUMBER.exec(source);
          if (!match) return fail('Invalid number');
          if (key) key.joinNext = true;
          segments.push({
            index: segments.length,
            start: i,
            end: i + match[0].length,
            value: match[0],
            role: 'value',
            valueKind: 'number',
            record,
            shapeIndex: shape.length,
          });
          shape.push('n');
          i += match[0].length;
        } else if (source.startsWith('true', i)) {
          shape.push('t');
          i += 4;
        } else if (source.startsWith('false', i)) {
          shape.push('f');
          i += 5;
        } else if (source.startsWith('null', i)) {
          shape.push('z');
          i += 4;
        } else {
          return fail('Expected a value');
        }

        if (!inArray()) record++;
        valueDone();
        continue;
      }
    }
  }

  if (state !== State.Done) return fail('Unexpected end of JSON');
  return { segments, shape };
}

/**
 * One segment per string token (keys carry the `key` role) and per number
 * literal. Invalid JSON is returned as a single block of text, flagged
 * `fallbackPlainText`.
 */
export function parseJson(source: string): ParsedDocument {
  const lexed = lexJson(source);
  if (lexed.error) {
    return parseWholeText(source, 'json', `The file is not valid JSON: ${lexed.error}.`);
  }
  return { format: 'json', source, segments: lexed.segments, fallbackPlainText: false };
}

function changedSegments(
  doc: ParsedDocument,
  replacements: readonly SegmentReplacement[],
): Map<number, string> {
  const values = new Map<number, string>();
  for (const replacement of replacements) {
    const segment = doc.segments[replacement.segmentIndex];
    if (!segment || replacement.value === segment.value) continue;
    values.set(segment.index, replacement.value);
  }
  return values;
}

/**
 * Splice each changed token into its range as `JSON.stringify(value)`. A
 * changed number literal becomes a string literal, which is still valid JSON
 * but a different type; those segments are reported in `typeChanged` so the
 * review can say so. Unchanged tokens keep their source bytes.
 */
export function rebuildJson(
  doc: ParsedDocument,
  replacements: readonly SegmentReplacement[],
): RebuildResult {
  if (doc.fallbackPlainText) return rebuildWholeText(doc, replacements);

  const values = changedSegments(doc, replacements);
  const changed = [...values.keys()].sort((a, b) => a - b);
  const typeChanged: number[] = [];
  const parts: string[] = [];
  let cursor = 0;

  for (const index of changed) {
    const segment = doc.segments[index];
    parts.push(doc.source.slice(cursor, segment.start), JSON.stringify(values.get(index)));
    cursor = segment.end;
    if (segment.valueKind === 'number') typeChanged.push(index);
  }
  parts.push(doc.source.slice(cursor));

  return { text: parts.join(''), typeChanged, formulaGuarded: [] };
}

/**
 * Lex the output and require the same shape as the source: the same nesting,
 * the same members in the same order, the same value types except where a
 * number was announced to become a string, and every token reading back as
 * written. Then require that no object gained a duplicate key: two keys that
 * resolve to one vault record (`Jane Doe` and `jane doe`) would both become
 * `[PERSON_1]`, and a consumer would silently keep only one of them.
 */
export function verifyJsonEquivalence(
  doc: ParsedDocument,
  output: string,
  replacements: readonly SegmentReplacement[] = [],
): EquivalenceResult {
  if (doc.fallbackPlainText) return { ok: true };

  const original = lexJson(doc.source);
  const rewritten = lexJson(output);
  if (original.error) return { ok: false, reason: 'The original file is not valid JSON.' };
  if (rewritten.error) {
    return { ok: false, reason: `The rewritten file is not valid JSON: ${rewritten.error}.` };
  }

  const values = changedSegments(doc, replacements);
  const expectedShape = [...original.shape];
  for (const index of values.keys()) {
    const segment = original.segments[index];
    if (segment?.valueKind === 'number' && segment.shapeIndex !== undefined) {
      expectedShape[segment.shapeIndex] = 's';
    }
  }

  if (
    rewritten.segments.length !== original.segments.length ||
    rewritten.shape.length !== expectedShape.length ||
    rewritten.shape.join('') !== expectedShape.join('')
  ) {
    return { ok: false, reason: 'The rewritten file does not have the same structure as the original.' };
  }

  for (let index = 0; index < original.segments.length; index++) {
    const expected = values.get(index) ?? original.segments[index].value;
    if (rewritten.segments[index].value !== expected) {
      return { ok: false, reason: 'A value in the rewritten file does not read back as written.' };
    }
  }

  // Only objects with a renamed key can have gained a duplicate.
  const renamedObjects = new Set<number>();
  for (const index of values.keys()) {
    const segment = original.segments[index];
    if (segment.role === 'key' && segment.container !== undefined) {
      renamedObjects.add(segment.container);
    }
  }
  if (renamedObjects.size === 0) return { ok: true };

  const keysByObject = new Map<number, Map<string, string>>();
  for (let index = 0; index < original.segments.length; index++) {
    const before = original.segments[index];
    if (before.role !== 'key' || before.container === undefined) continue;
    if (!renamedObjects.has(before.container)) continue;

    let keys = keysByObject.get(before.container);
    if (!keys) {
      keys = new Map();
      keysByObject.set(before.container, keys);
    }
    const after = rewritten.segments[index].value;
    const earlier = keys.get(after);
    // Keys that were already duplicates of each other in the source are not a new collision.
    if (earlier !== undefined && earlier !== before.value) {
      return {
        ok: false,
        reason: `Two different keys in one object would both become ${JSON.stringify(after)}.`,
      };
    }
    if (earlier === undefined) keys.set(after, before.value);
  }

  return { ok: true };
}
