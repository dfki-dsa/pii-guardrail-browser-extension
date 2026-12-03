import * as fs from 'fs';
import * as path from 'path';
import { JOINABLE_GAP_PATTERN, isJoinableGap } from '../../../src/offscreen/ner-provider';
import {
  CELL_SEPARATOR,
  KEY_VALUE_SEPARATOR,
  RECORD_SEPARATOR,
  buildProjection,
  isSelectedByDefault,
  mapSpansToSegments,
  parseDocument,
  scanSegmentsFor,
  type Projection,
  type ProjectionSpan,
} from '../../../src/shared/file-formats';
import type { DetectionSource, EntityType } from '../../../src/shared/message-types';

function spanOver(
  projection: Projection,
  needle: string,
  entity_type: EntityType = 'PERSON',
  source: DetectionSource = 'ner',
  from = 0,
): ProjectionSpan {
  const startChar = projection.text.indexOf(needle, from);
  if (startChar === -1) throw new Error(`"${needle}" not in projection`);
  return {
    startChar,
    endChar: startChar + needle.length,
    text: needle,
    entity_type,
    score: 0.9,
    source,
  };
}

// The pattern recognizers live in Rust. These are their sources, copied; the
// first test below fails if the crate no longer contains them, so a change
// there has to be looked at here too.
const RECOGNIZER_SOURCES = {
  phone: [
    String.raw`\+\d{1,3}[\s\-.]?\(?\d{1,4}\)?[\s\-.]?\d{1,4}[\s\-.]?\d{1,9}`,
    String.raw`\(\d{2,5}\)[\s\-.]?\d{2,4}[\s\-.]?\d{2,9}`,
    String.raw`\b\d{2,4}[\s\-.]\d{2,4}[\s\-.]\d{2,9}\b`,
    String.raw`\b\d{2,5}[\s\-.]\d{6,12}\b`,
  ],
  ssn: [String.raw`\b\d{3}-\d{2}-\d{4}\b`],
  card: [String.raw`\b(?:\d{4}[\s\-]?){3}\d{4}\b`],
  ip: [String.raw`\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b`],
  iban: [String.raw`\b[A-Z]{2}\d{2}[\s]?[\dA-Z]{4}[\s]?(?:[\dA-Z]{4}[\s]?){1,7}[\dA-Z]{1,4}\b`],
  date: [
    String.raw`\b\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}\b`,
    String.raw`\b\d{4}[/\-.]\d{1,2}[/\-.]\d{1,2}\b`,
  ],
  email: [String.raw`\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b`],
} as const;

function recognizers(): Array<{ name: string; regex: RegExp }> {
  return Object.entries(RECOGNIZER_SOURCES).map(([name, sources]) => ({
    name,
    regex: new RegExp(sources.map((source) => `(?:${source})`).join('|'), 'g'),
  }));
}

/** Every recognizer match in `text`, as [start, end) ranges. */
function recognizerMatches(text: string): Array<{ name: string; start: number; end: number }> {
  const found: Array<{ name: string; start: number; end: number }> = [];
  for (const { name, regex } of recognizers()) {
    for (const match of text.matchAll(regex)) {
      const start = match.index ?? 0;
      found.push({ name, start, end: start + match[0].length });
    }
  }
  return found;
}

/** Join groups with a separator and report which matches reach from one group into another. */
function matchesCrossingGroups(groups: readonly string[], separator: string): string[] {
  const text = groups.join(separator);
  const ranges: Array<{ start: number; end: number }> = [];
  let at = 0;
  for (const group of groups) {
    ranges.push({ start: at, end: at + group.length });
    at += group.length + separator.length;
  }
  return recognizerMatches(text)
    .filter((match) => !ranges.some((range) => match.start >= range.start && match.end <= range.end))
    .map((match) => `${match.name}:${text.slice(match.start, match.end)}`);
}

const DIGIT_GROUPS: ReadonlyArray<readonly string[]> = [
  ['212', '555', '1234'],
  ['4111', '1111', '1111', '1111'],
  ['+49', '30', '12345678'],
  ['030', '12345678'],
  ['(030)', '1234', '5678'],
  ['DE89', '3704', '0044', '0532', '0130', '00'],
  ['192', '168', '1', '1'],
  ['123', '45', '6789'],
  ['12', '05', '2024'],
  ['2024', '05', '12'],
  ['jane', 'example.com'],
];

describe('projection separators', () => {
  test('the recognizer patterns pinned here are the ones in the crate', () => {
    const rust = fs.readFileSync(
      path.join(__dirname, '../../../crate/src/regex_recognizers.rs'),
      'utf8',
    );

    for (const sources of Object.values(RECOGNIZER_SOURCES)) {
      for (const source of sources) expect(rust).toContain(source);
    }
  });

  test('the hazard is real: whitespace between cells fuses them into one number', () => {
    expect(matchesCrossingGroups(['212', '555', '1234'], '\t')).toContain('phone:212\t555\t1234');
    expect(matchesCrossingGroups(['4111', '1111', '1111', '1111'], '\n')).toContain(
      'card:4111\n1111\n1111\n1111',
    );
    expect(matchesCrossingGroups(['030', '12345678'], ' ')).toContain('phone:030 12345678');
  });

  test('whitespace alone is joinable for NER too, so it cannot separate cells', () => {
    expect(isJoinableGap(' ')).toBe(true);
    expect(isJoinableGap('\t')).toBe(true);
    expect(isJoinableGap(' \t ')).toBe(true);
  });

  test.each([
    ['cell', CELL_SEPARATOR],
    ['record', RECORD_SEPARATOR],
  ])('the %s separator is not joinable under JOINABLE_GAP_PATTERN', (_name, separator) => {
    expect(JOINABLE_GAP_PATTERN.test(separator)).toBe(false);
    expect(isJoinableGap(separator)).toBe(false);
    // It holds a character that is neither whitespace nor in the joinable
    // set, so no trimming or widening of the gap rule can make it joinable.
    expect(
      [...separator].some((char) => !/\s/.test(char) && !JOINABLE_GAP_PATTERN.test(char)),
    ).toBe(true);
  });

  test.each([
    ['cell', CELL_SEPARATOR],
    ['record', RECORD_SEPARATOR],
    ['key-value', KEY_VALUE_SEPARATOR],
  ])('no recognizer pattern matches across the %s separator', (_name, separator) => {
    for (const groups of DIGIT_GROUPS) {
      expect(matchesCrossingGroups(groups, separator)).toEqual([]);
    }
  });

  test('the key-value separator is joinable for NER, by design, and is cut on the way back', () => {
    expect(isJoinableGap(KEY_VALUE_SEPARATOR)).toBe(true);

    const doc = parseDocument('json', '{"Jordan": "Smith"}');
    const projection = buildProjection(doc.segments);
    expect(projection.text).toBe('Jordan: Smith');

    const mapped = mapSpansToSegments(projection, doc.segments, [spanOver(projection, 'Jordan: Smith')]);

    expect(mapped.map((span) => [span.role, span.text, span.splitAcrossSegments, span.selectedByDefault])).toEqual([
      ['key', 'Jordan', true, false],
      ['value', 'Smith', true, true],
    ]);
  });

  test('tab-separated numeric cells are not reported as one phone number', () => {
    const doc = parseDocument('csv', 'a\tb\tc\n212\t555\t1234\n');
    const projection = buildProjection(doc.segments);

    expect(doc.delimiter).toBe('\t');
    expect(projection.text).toBe('a | b | c |\n212 | 555 | 1234');
    expect(recognizerMatches(projection.text)).toEqual([]);
  });

  test('a column of numbers separated by newlines is not reported as one card number', () => {
    const doc = parseDocument('csv', '4111\n1111\n1111\n1111\n');
    const projection = buildProjection(doc.segments);

    expect(projection.text).toBe('4111 |\n1111 |\n1111 |\n1111');
    expect(recognizerMatches(projection.text)).toEqual([]);
  });

  test('JSON numbers side by side are not fused either', () => {
    const array = buildProjection(parseDocument('json', '[4111, 1111, 1111, 1111]').segments);
    const object = buildProjection(parseDocument('json', '{"030": 12345678, "212": "555 1234"}').segments);

    expect(array.text).toBe('4111 | 1111 | 1111 | 1111');
    expect(recognizerMatches(array.text)).toEqual([]);
    expect(object.text).toBe('030: 12345678 |\n212: 555 1234');
    expect(recognizerMatches(object.text)).toEqual([]);
  });

  test('a number that really is in one cell is still found', () => {
    const projection = buildProjection(parseDocument('csv', 'id,phone\n1,212-555-1234\n').segments);

    expect(recognizerMatches(projection.text).map((match) => projection.text.slice(match.start, match.end))).toContain(
      '212-555-1234',
    );
  });
});

describe('buildProjection', () => {
  test('pieces point at each segment’s value', () => {
    const doc = parseDocument('csv', 'name,note\n"Doe, Jane","said ""hi"""\n');
    const projection = buildProjection(doc.segments);

    expect(projection.text).toBe('name | note |\nDoe, Jane | said "hi"');
    for (const piece of projection.pieces) {
      expect(projection.text.slice(piece.start, piece.end)).toBe(doc.segments[piece.segmentIndex].value);
    }
    expect(projection.pieces.map((piece) => piece.segmentIndex)).toEqual([0, 1, 2, 3]);
  });

  test('empty cells have no piece, and a record still ends where it ended', () => {
    const doc = parseDocument('csv', 'a,b,c\n1,,\n,,2\n');
    const projection = buildProjection(doc.segments);

    expect(projection.text).toBe('a | b | c |\n1 |\n2');
    expect(projection.pieces.map((piece) => piece.segmentIndex)).toEqual([0, 1, 2, 3, 8]);
  });

  test('a whole-text document is its own projection', () => {
    const source = 'Dear Jane,\r\n\r\nline two\n';
    const doc = parseDocument('txt', source);

    expect(buildProjection(doc.segments)).toEqual({
      text: source,
      pieces: [{ segmentIndex: 0, start: 0, end: source.length }],
    });
  });

  test('nothing to scan gives an empty projection', () => {
    expect(buildProjection([])).toEqual({ text: '', pieces: [] });
  });

  test('a file name is projected with its scan value', () => {
    const doc = parseDocument('txt', 'hello');
    const { segments } = scanSegmentsFor(doc, 'Jane_Doe.txt');

    expect(buildProjection(segments).text).toBe('hello |\nJane Doe');
  });
});

describe('mapSpansToSegments', () => {
  const doc = parseDocument('csv', 'first,last,year\nJane,Doe,2026\n');
  const projection = buildProjection(doc.segments);

  test('the fixture projects as expected', () => {
    expect(projection.text).toBe('first | last | year |\nJane | Doe | 2026');
  });

  test('a span inside one segment maps to it, with indices relative to the segment', () => {
    const mapped = mapSpansToSegments(projection, doc.segments, [spanOver(projection, 'Doe')]);

    expect(mapped).toEqual([
      {
        segmentIndex: 4,
        startChar: 0,
        endChar: 3,
        text: 'Doe',
        entity_type: 'PERSON',
        score: 0.9,
        source: 'ner',
        role: 'value',
        valueKind: 'string',
        selectedByDefault: true,
      },
    ]);
  });

  test('a span inside a longer value keeps its offset', () => {
    const text = parseDocument('txt', 'Dear Jane Doe, hello');
    const textProjection = buildProjection(text.segments);
    const mapped = mapSpansToSegments(textProjection, text.segments, [spanOver(textProjection, 'Jane Doe')]);

    expect(mapped).toHaveLength(1);
    expect([mapped[0].segmentIndex, mapped[0].startChar, mapped[0].endChar]).toEqual([0, 5, 13]);
    expect(mapped[0].valueKind).toBe('text');
  });

  test('a span covering only separator characters is dropped', () => {
    expect(mapSpansToSegments(projection, doc.segments, [spanOver(projection, ' | ', 'MISC', 'ner', 22)])).toEqual([]);
    expect(mapSpansToSegments(projection, doc.segments, [spanOver(projection, ' |\n')])).toEqual([]);
    expect(mapSpansToSegments(projection, doc.segments, [spanOver(projection, '|', 'MISC', 'ner', 22)])).toEqual([]);
  });

  test('a span crossing separators is split at them and every part is kept and marked', () => {
    const mapped = mapSpansToSegments(projection, doc.segments, [spanOver(projection, 'Jane | Doe | 2026')]);

    expect(mapped.map((span) => [span.segmentIndex, span.startChar, span.endChar, span.text])).toEqual([
      [3, 0, 4, 'Jane'],
      [4, 0, 3, 'Doe'],
      [5, 0, 4, '2026'],
    ]);
    expect(mapped.every((span) => span.splitAcrossSegments === true)).toBe(true);
    expect(mapped.every((span) => span.selectedByDefault)).toBe(true);
    expect(mapped.every((span) => span.entity_type === 'PERSON')).toBe(true);
  });

  test('a span cut mid-cell on both sides keeps the partial ranges', () => {
    const mapped = mapSpansToSegments(projection, doc.segments, [spanOver(projection, 'ne | Do')]);

    expect(mapped.map((span) => [span.segmentIndex, span.startChar, span.endChar, span.text])).toEqual([
      [3, 2, 4, 'ne'],
      [4, 0, 2, 'Do'],
    ]);
  });

  test('a span that only runs over into a separator is clipped, not marked as split', () => {
    const mapped = mapSpansToSegments(projection, doc.segments, [spanOver(projection, 'Jane |')]);

    expect(mapped).toHaveLength(1);
    expect(mapped[0].text).toBe('Jane');
    expect(mapped[0].splitAcrossSegments).toBeUndefined();
  });

  test('a span across the record separator is split too', () => {
    const mapped = mapSpansToSegments(projection, doc.segments, [spanOver(projection, 'year |\nJane')]);

    expect(mapped.map((span) => [span.role, span.text, span.splitAcrossSegments])).toEqual([
      ['header', 'year', true],
      ['value', 'Jane', true],
    ]);
  });

  test('whitespace next to a cut is trimmed from a split part', () => {
    const spaced = parseDocument('csv', 'a,b\nJane , Doe\n');
    const spacedProjection = buildProjection(spaced.segments);
    expect(spacedProjection.text).toBe('a | b |\nJane  |  Doe');

    const mapped = mapSpansToSegments(spacedProjection, spaced.segments, [
      spanOver(spacedProjection, 'Jane  |  Doe'),
    ]);

    expect(mapped.map((span) => [span.segmentIndex, span.startChar, span.endChar, span.text])).toEqual([
      [2, 0, 4, 'Jane'],
      [3, 1, 4, 'Doe'],
    ]);
  });

  test('several spans map independently and keep their order', () => {
    const mapped = mapSpansToSegments(projection, doc.segments, [
      spanOver(projection, 'Jane'),
      spanOver(projection, '2026', 'DATE', 'regex'),
    ]);

    expect(mapped.map((span) => [span.segmentIndex, span.entity_type, span.source])).toEqual([
      [3, 'PERSON', 'ner'],
      [5, 'DATE', 'regex'],
    ]);
  });
});

describe('role defaults', () => {
  const json = parseDocument(
    'json',
    '{"jordan": "jordan", "jane@acme.example": "x", "Jane Doe": "y", "customer_name": "z", "$ref": "q"}',
  );
  const projection = buildProjection(json.segments);

  function mapped(needle: string, entity_type: EntityType, source: DetectionSource, from = 0) {
    return mapSpansToSegments(projection, json.segments, [spanOver(projection, needle, entity_type, source, from)])[0];
  }

  test('an NER-only hit on an identifier-shaped key is not selected', () => {
    expect(mapped('jordan', 'PERSON', 'ner')).toEqual(
      expect.objectContaining({ role: 'key', selectedByDefault: false }),
    );
    expect(mapped('customer_name', 'PERSON', 'ner')).toEqual(
      expect.objectContaining({ role: 'key', selectedByDefault: false }),
    );
    expect(mapped('$ref', 'MISC', 'ner')).toEqual(
      expect.objectContaining({ role: 'key', selectedByDefault: false }),
    );
  });

  test('an NER hit on part of an identifier-shaped key is not selected either', () => {
    expect(mapped('name', 'PERSON', 'ner')).toEqual(
      expect.objectContaining({ role: 'key', text: 'name', selectedByDefault: false }),
    );
  });

  test('the same string as a value is selected: key and value are separate review rows', () => {
    const asKey = mapped('jordan', 'PERSON', 'ner');
    const asValue = mapped('jordan', 'PERSON', 'ner', asKey.endChar);

    expect([asKey.role, asKey.selectedByDefault]).toEqual(['key', false]);
    expect([asValue.role, asValue.selectedByDefault]).toEqual(['value', true]);
    expect(asKey.text).toBe(asValue.text);
    expect(asKey.entity_type).toBe(asValue.entity_type);
  });

  test('a pattern hit on a key is selected', () => {
    expect(mapped('jane@acme.example', 'EMAIL', 'regex')).toEqual(
      expect.objectContaining({ role: 'key', selectedByDefault: true }),
    );
  });

  test('an NER hit on a key that is not identifier-shaped is selected', () => {
    expect(mapped('Jane Doe', 'PERSON', 'ner')).toEqual(
      expect.objectContaining({ role: 'key', selectedByDefault: true }),
    );
  });

  test('a blocklist match on a key is selected', () => {
    expect(mapped('jordan', 'MISC', 'manual')).toEqual(
      expect.objectContaining({ role: 'key', selectedByDefault: true }),
    );
  });

  test('CSV headers follow the same rule; data cells are always selected', () => {
    const csv = parseDocument('csv', 'name,email\nJane Doe,jane@example.com\njordan,j@example.com\n');
    const csvProjection = buildProjection(csv.segments);
    expect(csv.hasHeader).toBe(true);

    const [header] = mapSpansToSegments(csvProjection, csv.segments, [spanOver(csvProjection, 'name')]);
    const [cell] = mapSpansToSegments(csvProjection, csv.segments, [spanOver(csvProjection, 'jordan')]);
    const [headerByPattern] = mapSpansToSegments(csvProjection, csv.segments, [
      spanOver(csvProjection, 'email', 'EMAIL', 'regex'),
    ]);

    expect([header.role, header.selectedByDefault]).toEqual(['header', false]);
    expect([cell.role, cell.selectedByDefault]).toEqual(['value', true]);
    expect([headerByPattern.role, headerByPattern.selectedByDefault]).toEqual(['header', true]);
  });

  test('isSelectedByDefault judges the whole segment, trimmed', () => {
    expect(isSelectedByDefault({ role: 'header', value: ' name ' }, 'ner')).toBe(false);
    expect(isSelectedByDefault({ role: 'header', value: 'full name' }, 'ner')).toBe(true);
    expect(isSelectedByDefault({ role: 'key', value: '2024' }, 'ner')).toBe(true);
    expect(isSelectedByDefault({ role: 'value', value: 'jordan' }, 'ner')).toBe(true);
    expect(isSelectedByDefault({ role: 'filename', value: 'jordan' }, 'ner')).toBe(true);
  });
});
