import { EntityMap } from '../../../src/shared/entity-map';
import { emptyVaultData } from '../../../src/shared/identity-vault';
import {
  decodeTextBytes,
  encodeText,
  parseDocument,
  rebuildDocument,
  sanitizeDocument,
  scanDocument,
  scanSegmentsFor,
  type FileFormat,
} from '../../../src/shared/file-formats';
import { DEFAULT_SETTINGS } from '../../../src/shared/constants';
import { fakeDetector, spanIn } from './helpers';

function bytesOf(text: string, encoding: 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16be'): Uint8Array {
  if (encoding === 'utf-8') return new TextEncoder().encode(text);
  if (encoding === 'utf-8-bom') return Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]);
  const little = encoding === 'utf-16le';
  const bytes: number[] = little ? [0xff, 0xfe] : [0xfe, 0xff];
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (little) bytes.push(unit & 0xff, unit >> 8);
    else bytes.push(unit >> 8, unit & 0xff);
  }
  return Uint8Array.from(bytes);
}

const FILES: Array<[FileFormat, string]> = [
  ['txt', 'Zoë Müller\r\nwrote on two lines\r\n'],
  ['md', '# Notes\r\n\r\n- [Jane](https://example.com)\r\n\r\n```\r\ncode `tick`\r\n```\r\n'],
  ['csv', 'name;note\r\n"Doe; Jane";"said ""hi""\r\nand left"\r\nMüller;😀\r\n'],
  ['json', '{\r\n\t"name": "Zo\\u00eb",\r\n\t"big": 123456789012345678901234567890,\r\n\t"dup": 1, "dup": 2\r\n}\r\n'],
  ['csv', 'a,b\n"never closed,c\n'],
  ['json', '{"trailing": "comma",}'],
];

describe('identity, byte for byte', () => {
  const encodings = ['utf-8', 'utf-8-bom', 'utf-16le', 'utf-16be'] as const;

  for (const [format, text] of FILES) {
    test.each(encodings)(`a .${format} file (${JSON.stringify(text.slice(0, 16))}…) in %s comes back as the same bytes`, (encoding) => {
      const original = bytesOf(text, encoding);
      const decoded = decodeTextBytes(original);
      if (decoded.kind !== 'text') throw new Error(`expected text, got ${decoded.kind}`);

      const doc = parseDocument(format, decoded.text);
      const rebuilt = rebuildDocument(doc, []).text;
      const sanitized = sanitizeDocument(doc, doc.segments, []);

      expect(rebuilt).toBe(text);
      expect(sanitized.ok && sanitized.text).toBe(text);
      expect(Array.from(encodeText(rebuilt, decoded.encoding, decoded.bom))).toEqual(Array.from(original));
    });
  }
});

describe('sanitizeDocument', () => {
  test('with the vault off, replacements come from the conversation EntityMap', () => {
    const doc = parseDocument('csv', 'id,name\n1,Jane Doe\n2,John Roe\n3,Jane Doe\n');
    const map = new EntityMap();
    const result = sanitizeDocument(
      doc,
      doc.segments,
      [
        spanIn(doc.segments, 3, 'Jane Doe', 'PERSON'),
        spanIn(doc.segments, 5, 'John Roe', 'PERSON'),
        spanIn(doc.segments, 7, 'Jane Doe', 'PERSON'),
      ],
      { entityMap: map },
    );

    expect(result.ok && result.text).toBe('id,name\n1,[PERSON_1]\n2,[PERSON_2]\n3,[PERSON_1]\n');
    expect(result.ok && result.entityMap).toBe(map);
    expect(result.ok && result.recordsTouched).toEqual([]);
    expect(result.ok && result.replacedCount).toBe(3);
    expect(map.toStored()).toEqual({ '[PERSON_1]': 'Jane Doe', '[PERSON_2]': 'John Roe' });
  });

  test('with the vault on, one identity across many cells is one record', () => {
    const doc = parseDocument('csv', 'id,name\n1,Jane Doe\n2,jane doe\n3,John Roe\n4,JANE DOE\n');
    const vault = emptyVaultData();
    const result = sanitizeDocument(
      doc,
      doc.segments,
      [
        spanIn(doc.segments, 3, 'Jane Doe', 'PERSON'),
        spanIn(doc.segments, 5, 'jane doe', 'PERSON'),
        spanIn(doc.segments, 7, 'John Roe', 'PERSON'),
        spanIn(doc.segments, 9, 'JANE DOE', 'PERSON'),
      ],
      { vault: { data: vault, defaultMode: 'placeholder' } },
    );

    expect(result.ok && result.text).toBe('id,name\n1,[PERSON_1]\n2,[PERSON_1]\n3,[PERSON_2]\n4,[PERSON_1]\n');
    expect(vault.records).toHaveLength(2);
    expect(vault.records[0].usageCount).toBe(3);
    expect(result.ok && result.recordsCreated.map((record) => record.placeholder)).toEqual([
      '[PERSON_1]',
      '[PERSON_2]',
    ]);
    expect(result.ok && result.recordsTouched).toHaveLength(4);
    expect(result.ok && result.entityMap.getOriginal('[PERSON_1]')).toBe('Jane Doe');
  });

  test('an identity already in the vault keeps its token, and none is created', () => {
    const vault = emptyVaultData();
    const first = parseDocument('txt', 'Call Jane Doe.');
    sanitizeDocument(first, first.segments, [spanIn(first.segments, 0, 'Jane Doe', 'PERSON')], {
      vault: { data: vault, defaultMode: 'placeholder' },
    });

    const second = parseDocument('json', '{"owner": "jane doe"}');
    const result = sanitizeDocument(second, second.segments, [spanIn(second.segments, 1, 'jane doe', 'PERSON')], {
      vault: { data: vault, defaultMode: 'placeholder' },
    });

    expect(result.ok && result.text).toBe('{"owner": "[PERSON_1]"}');
    expect(result.ok && result.recordsCreated).toEqual([]);
    expect(vault.records).toHaveLength(1);
  });

  test('a span that names a segment that does not exist is ignored', () => {
    const doc = parseDocument('txt', 'hello');
    const stray = { ...spanIn(doc.segments, 0, 'hello', 'MISC'), segmentIndex: 7 };

    expect(sanitizeDocument(doc, doc.segments, [stray])).toEqual(
      expect.objectContaining({ ok: true, text: 'hello', replacedCount: 0 }),
    );
  });

  test('scan, approve the default selection, and rebuild: a whole file end to end', async () => {
    const source = '{"jordan": {"email": "jordan@example.com", "manager": "Jane Doe"}, "phone": 4915112345678}';
    const doc = parseDocument('json', source);
    const { segments } = scanSegmentsFor(doc, 'Jane_Doe_export.json');
    const detect = fakeDetector([
      { pattern: /Jane Doe/, entity_type: 'PERSON' },
      { pattern: /\bjordan\b(?!@)/, entity_type: 'PERSON' },
      { pattern: /[a-z]+@example\.com/, entity_type: 'EMAIL', source: 'regex', score: 0.95 },
      { pattern: /\b4915112345678\b/, entity_type: 'PHONE', source: 'regex' },
    ]);

    const scanned = await scanDocument({ segments, format: 'json' }, { detect, settings: DEFAULT_SETTINGS });
    if (scanned.status !== 'ok') throw new Error(scanned.status);

    // The NER-only hit on the identifier-shaped key "jordan" is found but left unticked.
    const key = scanned.spans.find((span) => span.role === 'key');
    expect(key).toEqual(expect.objectContaining({ text: 'jordan', selectedByDefault: false }));

    const approved = scanned.spans.filter((span) => span.selectedByDefault);
    const result = sanitizeDocument(doc, segments, approved, { filename: 'Jane_Doe_export.json' });

    expect(result.ok && result.text).toBe(
      '{"jordan": {"email": "[EMAIL_1]", "manager": "[PERSON_1]"}, "phone": "[PHONE_1]"}',
    );
    expect(result.ok && result.filename).toBe('[PERSON_1]_export.json');
    expect(result.ok && result.typeChanged).toHaveLength(1);
    expect(result.ok && JSON.parse(result.text).phone).toBe('[PHONE_1]');
  });
});
