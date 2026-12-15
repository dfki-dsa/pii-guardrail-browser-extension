import { emptyVaultData } from '../../../src/shared/identity-vault';
import {
  buildProjection,
  parseDocument,
  parseJson,
  rebuildDocument,
  rebuildJson,
  sanitizeDocument,
  verifyEquivalence,
  verifyJsonEquivalence,
  type Segment,
  type SegmentReplacement,
} from '../../../src/shared/file-formats';
import { spanIn } from './helpers';

function replace(segmentIndex: number, value: string): SegmentReplacement {
  return { segmentIndex, value };
}

function summary(segments: readonly Segment[]): Array<[string, string, string]> {
  return segments.map((segment) => [segment.role, segment.valueKind ?? '', segment.value]);
}

const AWKWARD_JSON = [
  '{}',
  '[]',
  '"just a string"',
  '42',
  'null',
  ' \n\t{ "a" : 1 ,\r\n  "b":[ ] }\n\n',
  '{"name":"Jane Doe","tags":["a","b"],"age":41,"ok":true,"none":null}',
  '{\n    "indented": {\n        "deeply": [1, 2, {"x": "y"}]\n    }\n}\n',
  '{"escapes": "tab\\t quote\\" slash\\/ back\\\\ nl\\n u\\u00e9 pair\\ud83d\\ude00 lone\\ud83d"}',
  '{"dup": 1, "dup": 2, "dup": {"dup": 3}}',
  '{"big": 123456789012345678901234567890, "precise": 0.1000000000000000055511151231257827, "exp": -1.5E+400, "zero": -0}',
  '{"Zoë": "Müller", "日本": "😀"}',
  '{"": "", "empty key and value": ""}',
  '[[[[["deep"]]]]]',
];

describe('.json identity', () => {
  test.each(AWKWARD_JSON)('rebuilds %j unchanged when nothing is replaced', (source) => {
    const doc = parseDocument('json', source);

    expect(doc.fallbackPlainText).toBe(false);
    expect(rebuildDocument(doc, []).text).toBe(source);
    expect(verifyEquivalence(doc, source)).toEqual({ ok: true });
  });

  test('every segment range holds exactly its token', () => {
    const source = '{ "name" : "Jane \\"JD\\" Doe", "age": 41, "pi": -3.14e0 }';
    const doc = parseJson(source);

    expect(doc.segments.map((segment) => source.slice(segment.start, segment.end))).toEqual([
      '"name"',
      '"Jane \\"JD\\" Doe"',
      '"age"',
      '41',
      '"pi"',
      '-3.14e0',
    ]);
  });
});

describe('lexing', () => {
  test('keys, string values and number literals are segments with their roles', () => {
    const doc = parseJson('{"name": "Jane Doe", "tags": ["a", "b"], "age": 41, "ok": true}');

    expect(summary(doc.segments)).toEqual([
      ['key', 'string', 'name'],
      ['value', 'string', 'Jane Doe'],
      ['key', 'string', 'tags'],
      ['value', 'string', 'a'],
      ['value', 'string', 'b'],
      ['key', 'string', 'age'],
      ['value', 'number', '41'],
      ['key', 'string', 'ok'],
    ]);
  });

  test('string values are decoded; number literals keep every digit', () => {
    const doc = parseJson('{"s": "caf\\u00e9 \\"x\\" \\n", "n": 123456789012345678901234567890.5e-3}');

    expect(doc.segments[1].value).toBe('café "x" \n');
    expect(doc.segments[3].value).toBe('123456789012345678901234567890.5e-3');
  });

  test('duplicate keys are all kept, each as its own segment', () => {
    const doc = parseJson('{"a": "x", "a": "y"}');

    expect(summary(doc.segments).map((entry) => entry[2])).toEqual(['a', 'x', 'a', 'y']);
  });

  test('very deep nesting is lexed without recursion', () => {
    const depth = 100_000;
    const source = `${'['.repeat(depth)}"deep"${']'.repeat(depth)}`;

    const doc = parseJson(source);

    expect(doc.fallbackPlainText).toBe(false);
    expect(doc.segments).toHaveLength(1);
    expect(doc.segments[0].value).toBe('deep');
    expect(rebuildJson(doc, [replace(0, '[PERSON_1]')]).text).toBe(
      `${'['.repeat(depth)}"[PERSON_1]"${']'.repeat(depth)}`,
    );
    expect(verifyJsonEquivalence(doc, source)).toEqual({ ok: true });
  });

  test('the projection reads "key: value", with a bar ending each member', () => {
    const doc = parseJson('{"name": "Jane Doe", "tags": ["a", "b"], "address": {"city": "Berlin"}, "age": 41}');

    expect(buildProjection(doc.segments).text).toBe(
      'name: Jane Doe |\ntags |\na | b |\naddress |\ncity: Berlin |\nage: 41',
    );
  });

  test('a key whose value is a literal or empty stands alone in the projection', () => {
    const doc = parseJson('{"active": true, "note": "", "name": "Jane"}');

    expect(buildProjection(doc.segments).text).toBe('active |\nnote |\nname: Jane');
  });
});

describe('invalid JSON falls back to plain text', () => {
  test.each([
    ['a trailing comma', '{"name": "Jane Doe",}'],
    ['a trailing comma in an array', '["Jane Doe",]'],
    ['single quotes', "{'name': 'Jane Doe'}"],
    ['an unquoted key', '{name: "Jane Doe"}'],
    ['a truncated file', '{"name": "Jane Doe"'],
    ['an unterminated string', '{"name": "Jane Doe}'],
    ['two values', '{"name": "Jane Doe"} {"x": 1}'],
    ['a comment', '{"name": "Jane Doe"} // note'],
    ['a bad escape', '{"name": "Jane\\x Doe"}'],
    ['a bad unicode escape', '{"name": "Jane\\u12 Doe"}'],
    ['a raw line break in a string', '{"name": "Jane\nDoe"}'],
    ['a leading zero', '{"n": 012, "name": "Jane Doe"}'],
    ['a bare minus', '{"n": -, "name": "Jane Doe"}'],
    ['a mismatched bracket', '{"names": ["Jane Doe"}'],
    ['NaN', '{"n": NaN, "name": "Jane Doe"}'],
    ['an empty file', ''],
    ['whitespace only', '  \n'],
  ])('%s', (_what, source) => {
    const doc = parseJson(source);

    expect(doc.fallbackPlainText).toBe(true);
    expect(doc.format).toBe('json');
    expect(rebuildDocument(doc, []).text).toBe(source);
    if (source.length > 0) {
      expect(doc.fallbackReason).toMatch(/not valid JSON/);
      expect(doc.segments).toHaveLength(1);
      expect(doc.segments[0].value).toBe(source);
    }
  });

  test('replacements are typed placeholders even when the vault says synthetic', () => {
    const source = '{"name": "Jane Doe",}';
    const doc = parseJson(source);
    const vault = emptyVaultData();
    const result = sanitizeDocument(doc, doc.segments, [spanIn(doc.segments, 0, 'Jane Doe', 'PERSON')], {
      vault: { data: vault, defaultMode: 'synthetic' },
    });

    expect(vault.records[0].replacementMode).toBe('synthetic');
    expect(result.ok && result.text).toBe('{"name": "[PERSON_1]",}');
  });
});

describe('re-encoding changed tokens', () => {
  test('a changed string is written with JSON.stringify; untouched tokens keep their escapes', () => {
    const source = '{"a": "caf\\u00e9", "b": "Jane \\"JD\\" Doe", "c": "tab\\there"}';
    const doc = parseJson(source);

    expect(rebuildJson(doc, [replace(3, '[PERSON_1]')]).text).toBe(
      '{"a": "caf\\u00e9", "b": "[PERSON_1]", "c": "tab\\there"}',
    );
  });

  test('a new value holding quotes, backslashes and line breaks is escaped', () => {
    const doc = parseJson('{"note": "x"}');
    const value = 'He said "hi"\\ and\nleft\t.';
    const replacements = [replace(1, value)];
    const output = rebuildJson(doc, replacements).text;

    expect(output).toBe('{"note": "He said \\"hi\\"\\\\ and\\nleft\\t."}');
    expect(JSON.parse(output)).toEqual({ note: value });
    expect(verifyJsonEquivalence(doc, output, replacements)).toEqual({ ok: true });
  });

  test('whitespace, key order and big numbers survive a replacement elsewhere', () => {
    const source = '{\n  "z": 123456789012345678901234567890,\n  "name" :   "Jane Doe" ,\n  "a": 0.1000000000000000055511151231257827\n}\n';
    const doc = parseJson(source);
    const result = sanitizeDocument(doc, doc.segments, [spanIn(doc.segments, 3, 'Jane Doe', 'PERSON')]);

    expect(result.ok && result.text).toBe(source.replace('Jane Doe', '[PERSON_1]'));
  });

  test('a span inside a longer string replaces only the span', () => {
    const doc = parseJson('{"note": "Call Jane Doe at 9"}');
    const result = sanitizeDocument(doc, doc.segments, [spanIn(doc.segments, 1, 'Jane Doe', 'PERSON')]);

    expect(result.ok && result.text).toBe('{"note": "Call [PERSON_1] at 9"}');
  });

  test('a changed key is renamed in place', () => {
    const doc = parseJson('{"jane@acme.example": {"role": "admin"}}');
    const result = sanitizeDocument(doc, doc.segments, [
      spanIn(doc.segments, 0, 'jane@acme.example', 'EMAIL', { source: 'regex' }),
    ]);

    expect(result.ok && result.text).toBe('{"[EMAIL_1]": {"role": "admin"}}');
  });
});

describe('number literals', () => {
  test('a number detected as PII becomes a string literal, reported as a type change', () => {
    const source = '{"id": 7, "phone": 4915112345678, "ratio": 0.5}';
    const doc = parseJson(source);
    const result = sanitizeDocument(doc, doc.segments, [
      spanIn(doc.segments, 3, '4915112345678', 'PHONE', { source: 'regex' }),
    ]);

    expect(result.ok && result.text).toBe('{"id": 7, "phone": "[PHONE_1]", "ratio": 0.5}');
    expect(result.ok && result.typeChanged).toEqual([3]);
    expect(result.ok && JSON.parse(result.text)).toEqual({ id: 7, phone: '[PHONE_1]', ratio: 0.5 });
  });

  test('the type change is accepted by the equivalence check only where it was announced', () => {
    const source = '{"phone": 4915112345678, "other": 5}';
    const doc = parseJson(source);
    const replacements = [replace(1, '[PHONE_1]')];

    expect(verifyJsonEquivalence(doc, '{"phone": "[PHONE_1]", "other": 5}', replacements)).toEqual({ ok: true });
    // The other number turning into a string was not announced.
    expect(verifyJsonEquivalence(doc, '{"phone": "[PHONE_1]", "other": "5"}', replacements).ok).toBe(false);
    // Nor was the announced one staying a number.
    expect(verifyJsonEquivalence(doc, '{"phone": 1, "other": 5}', replacements).ok).toBe(false);
  });

  test('an unchanged number keeps its source text and its type', () => {
    const doc = parseJson('[1.50, 2e3, -0]');

    expect(rebuildJson(doc, [replace(0, '1.50')]).text).toBe('[1.50, 2e3, -0]');
    expect(rebuildJson(doc, [replace(0, '1.50')]).typeChanged).toEqual([]);
  });
});

describe('structural equivalence', () => {
  const source = '{"name": "Jane Doe", "tags": ["a", "b"]}';

  test('accepts the codec’s own rewrite', () => {
    const doc = parseJson(source);
    const replacements = [replace(1, '[PERSON_1]'), replace(3, 'x "quoted"')];

    expect(verifyJsonEquivalence(doc, rebuildJson(doc, replacements).text, replacements)).toEqual({ ok: true });
  });

  test.each([
    ['invalid JSON', '{"name": "[PERSON_1]", "tags": ["a", "b"}'],
    ['a missing member', '{"name": "[PERSON_1]"}'],
    ['an extra element', '{"name": "[PERSON_1]", "tags": ["a", "b", "c"]}'],
    ['different nesting', '{"name": "[PERSON_1]", "tags": [["a", "b"]]}'],
    ['a value that became a key', '{"name": "[PERSON_1]", "tags": {"a": "b"}}'],
    ['a string that became a number', '{"name": 1, "tags": ["a", "b"]}'],
    ['a string that became null', '{"name": null, "tags": ["a", "b"]}'],
    ['an unannounced change to another value', '{"name": "[PERSON_1]", "tags": ["a", "B"]}'],
    ['the replacement not applied', '{"name": "Jane Doe", "tags": ["a", "b"]}'],
  ])('rejects %s', (_what, output) => {
    const doc = parseJson(source);

    expect(verifyJsonEquivalence(doc, output, [replace(1, '[PERSON_1]')]).ok).toBe(false);
  });
});

describe('key collisions', () => {
  test('two keys that resolve to one vault record are caught and the file is blocked', () => {
    const source = '{"Jane Doe": 1, "jane doe": 2}';
    const doc = parseJson(source);
    const vault = emptyVaultData();
    const result = sanitizeDocument(
      doc,
      doc.segments,
      [spanIn(doc.segments, 0, 'Jane Doe', 'PERSON'), spanIn(doc.segments, 2, 'jane doe', 'PERSON')],
      { vault: { data: vault, defaultMode: 'placeholder' } },
    );

    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toMatch(/keys in one object would both become "\[PERSON_1\]"/);
  });

  test('a renamed key that lands on a key already there is caught', () => {
    const doc = parseJson('{"[PERSON_1]": 1, "Jane Doe": 2}');

    expect(verifyJsonEquivalence(doc, '{"[PERSON_1]": 1, "[PERSON_1]": 2}', [replace(2, '[PERSON_1]')]).ok).toBe(
      false,
    );
  });

  test('the same key in two different objects is not a collision', () => {
    const source = '[{"Jane Doe": 1}, {"jane doe": 2}]';
    const doc = parseJson(source);
    const vault = emptyVaultData();
    const result = sanitizeDocument(
      doc,
      doc.segments,
      [spanIn(doc.segments, 0, 'Jane Doe', 'PERSON'), spanIn(doc.segments, 2, 'jane doe', 'PERSON')],
      { vault: { data: vault, defaultMode: 'placeholder' } },
    );

    expect(result.ok && result.text).toBe('[{"[PERSON_1]": 1}, {"[PERSON_1]": 2}]');
  });

  test('keys that were already duplicates in the source are not a new collision', () => {
    const doc = parseJson('{"Jane Doe": 1, "Jane Doe": 2, "other": 3}');
    const result = sanitizeDocument(doc, doc.segments, [
      spanIn(doc.segments, 0, 'Jane Doe', 'PERSON'),
      spanIn(doc.segments, 2, 'Jane Doe', 'PERSON'),
    ]);

    expect(result.ok && result.text).toBe('{"[PERSON_1]": 1, "[PERSON_1]": 2, "other": 3}');
  });

  test('a key and a value becoming the same token is not a collision', () => {
    const doc = parseJson('{"Jane Doe": "Jane Doe"}');
    const result = sanitizeDocument(doc, doc.segments, [
      spanIn(doc.segments, 0, 'Jane Doe', 'PERSON'),
      spanIn(doc.segments, 1, 'Jane Doe', 'PERSON'),
    ]);

    expect(result.ok && result.text).toBe('{"[PERSON_1]": "[PERSON_1]"}');
  });

  test('a blocked file leaves no text to upload', () => {
    const doc = parseJson('{"Jane Doe": 1, "jane doe": 2}');
    const result = sanitizeDocument(
      doc,
      doc.segments,
      [spanIn(doc.segments, 0, 'Jane Doe', 'PERSON'), spanIn(doc.segments, 2, 'jane doe', 'PERSON')],
      { vault: { data: emptyVaultData(), defaultMode: 'placeholder' } },
    );

    expect(result).toEqual({ ok: false, reason: expect.any(String) });
  });
});
