import {
  MAX_FILE_GUARD_BYTES,
  MAX_FILE_GUARD_FILES,
  MAX_OFFICE_GUARD_BYTES,
  MAX_PDF_GUARD_BYTES,
  classifyUploadFile,
  decodeTextBytes,
  encodeText,
  fileExtension,
  type DecodedText,
} from '../../../src/shared/file-formats/encoding';

const SAMPLE = 'Zoë Müller,日本\r\n"quoted\nline",😀\n';

function utf8(text: string, bom = false): Uint8Array {
  const body = new TextEncoder().encode(text);
  return bom ? Uint8Array.from([0xef, 0xbb, 0xbf, ...body]) : body;
}

function utf16(text: string, littleEndian: boolean): Uint8Array {
  const bytes: number[] = littleEndian ? [0xff, 0xfe] : [0xfe, 0xff];
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (littleEndian) bytes.push(unit & 0xff, unit >> 8);
    else bytes.push(unit >> 8, unit & 0xff);
  }
  return Uint8Array.from(bytes);
}

function decoded(bytes: Uint8Array): DecodedText {
  const result = decodeTextBytes(bytes);
  if (result.kind !== 'text') throw new Error(`expected text, got ${result.kind}`);
  return result;
}

describe('limits', () => {
  test('are one mebibyte and ten files', () => {
    expect(MAX_FILE_GUARD_BYTES).toBe(1024 * 1024);
    expect(MAX_FILE_GUARD_FILES).toBe(10);
  });
});

describe('decodeTextBytes / encodeText', () => {
  const cases: Array<[string, Uint8Array, string, number]> = [
    ['UTF-8 without BOM', utf8(SAMPLE), 'utf-8', 0],
    ['UTF-8 with BOM', utf8(SAMPLE, true), 'utf-8', 3],
    ['UTF-16LE with BOM', utf16(SAMPLE, true), 'utf-16le', 2],
    ['UTF-16BE with BOM', utf16(SAMPLE, false), 'utf-16be', 2],
  ];

  test.each(cases)('%s decodes to the text and re-encodes to the same bytes', (_name, bytes, encoding, bomLength) => {
    const result = decoded(bytes);

    expect(result.text).toBe(SAMPLE);
    expect(result.encoding).toBe(encoding);
    expect(Array.from(result.bom)).toEqual(Array.from(bytes.slice(0, bomLength)));
    expect(Array.from(encodeText(result.text, result.encoding, result.bom))).toEqual(Array.from(bytes));
  });

  test('the BOM is not part of the decoded text', () => {
    expect(decoded(utf8('abc', true)).text).toBe('abc');
    expect(decoded(utf16('abc', true)).text).toBe('abc');
    expect(decoded(utf16('abc', false)).text).toBe('abc');
  });

  test('an empty file is empty text', () => {
    const result = decoded(new Uint8Array(0));

    expect(result.text).toBe('');
    expect(encodeText(result.text, result.encoding, result.bom)).toHaveLength(0);
  });

  test('a file that is only a BOM round-trips', () => {
    const bytes = Uint8Array.from([0xef, 0xbb, 0xbf]);
    const result = decoded(bytes);

    expect(result.text).toBe('');
    expect(Array.from(encodeText(result.text, result.encoding, result.bom))).toEqual([0xef, 0xbb, 0xbf]);
  });

  test('changed text is written in the original encoding with the original BOM', () => {
    const result = decoded(utf16('Jane Doe', true));
    const out = encodeText('[PERSON_1]', result.encoding, result.bom);

    expect(decoded(out).text).toBe('[PERSON_1]');
    expect(Array.from(out.slice(0, 2))).toEqual([0xff, 0xfe]);
    expect(out).toHaveLength(2 + '[PERSON_1]'.length * 2);
  });

  test('NUL bytes make a file binary whatever its extension', () => {
    expect(decodeTextBytes(Uint8Array.from([0x61, 0x00, 0x62])).kind).toBe('binary');
    expect(decodeTextBytes(utf8('a\u0000b', true)).kind).toBe('binary');
    expect(decodeTextBytes(utf16('a\u0000b', true)).kind).toBe('binary');
  });

  test('UTF-16 without a BOM is not guessed at', () => {
    const withoutBom = utf16('plain text', true).slice(2);

    expect(decodeTextBytes(withoutBom).kind).toBe('binary');
  });

  test('a UTF-32 BOM is not mistaken for UTF-16 text', () => {
    const utf32le = Uint8Array.from([0xff, 0xfe, 0x00, 0x00, 0x61, 0x00, 0x00, 0x00]);

    expect(decodeTextBytes(utf32le).kind).toBe('binary');
  });

  test('legacy single-byte encodings are refused, not replaced', () => {
    // "café" in Windows-1252: 0xE9 alone is not valid UTF-8.
    expect(decodeTextBytes(Uint8Array.from([0x63, 0x61, 0x66, 0xe9])).kind).toBe('encoding-error');
    // A truncated multi-byte sequence.
    expect(decodeTextBytes(Uint8Array.from([0x61, 0xe2, 0x82])).kind).toBe('encoding-error');
    // An overlong encoding of "/".
    expect(decodeTextBytes(Uint8Array.from([0xc0, 0xaf])).kind).toBe('encoding-error');
  });

  test('UTF-16 with an odd number of bytes is refused', () => {
    expect(decodeTextBytes(Uint8Array.from([0xff, 0xfe, 0x61, 0x00, 0x62])).kind).toBe('encoding-error');
  });

  test('more than the cap is oversized', () => {
    const big = new Uint8Array(MAX_FILE_GUARD_BYTES + 1).fill(0x61);
    const atCap = new Uint8Array(MAX_FILE_GUARD_BYTES).fill(0x61);

    expect(decodeTextBytes(big).kind).toBe('oversized');
    expect(decodeTextBytes(atCap).kind).toBe('text');
  });
});

describe('fileExtension', () => {
  test('is lower-cased and keeps its dot', () => {
    expect(fileExtension('Report.TXT')).toBe('.txt');
    expect(fileExtension('archive.tar.gz')).toBe('.gz');
  });

  test('is empty for a name with none', () => {
    expect(fileExtension('README')).toBe('');
    expect(fileExtension('.env')).toBe('');
    expect(fileExtension('trailing.')).toBe('');
  });
});

describe('classifyUploadFile', () => {
  test.each([
    ['notes.txt', 'txt'],
    ['README.md', 'md'],
    ['contacts.csv', 'csv'],
    ['export.json', 'json'],
    ['SHOUTING.TXT', 'txt'],
  ])('%s is a supported text file', (name, format) => {
    expect(classifyUploadFile({ name, size: 10 })).toEqual({ kind: 'text', format });
  });

  test('does not trust File.type for a supported extension', () => {
    expect(
      classifyUploadFile({ name: 'contacts.csv', type: 'application/vnd.ms-excel', size: 10 }),
    ).toEqual({ kind: 'text', format: 'csv' });
    expect(classifyUploadFile({ name: 'notes.txt', type: 'image/png', size: 10 })).toEqual({
      kind: 'text',
      format: 'txt',
    });
  });

  test.each(['a.png', 'a.jpg', 'a.JPEG', 'a.gif', 'a.webp', 'a.svg', 'a.bmp'])(
    '%s is an image',
    (name) => {
      expect(classifyUploadFile({ name, size: 10 })).toEqual({ kind: 'image' });
    },
  );

  test('a file with no extension is an image only when its type says so', () => {
    expect(classifyUploadFile({ name: 'image', type: 'image/png', size: 10 })).toEqual({ kind: 'image' });
    expect(classifyUploadFile({ name: 'pasted', type: 'text/plain', size: 10 })).toEqual({
      kind: 'unsupported',
      reason: 'unsupported-type',
    });
    expect(classifyUploadFile({ name: 'pasted', size: 10 })).toEqual({
      kind: 'unsupported',
      reason: 'unsupported-type',
    });
  });

  test.each(['letter.doc', 'sheet.xls', 'macro.docm', 'macro.xlsm', 'archive.zip', 'page.html', 'data.xml'])(
    '%s is an unsupported document',
    (name) => {
      expect(classifyUploadFile({ name, size: 10 })).toEqual({
        kind: 'unsupported',
        reason: 'unsupported-type',
      });
    },
  );

  test('a .pdf is classified as a PDF document, up to its own size cap', () => {
    expect(classifyUploadFile({ name: 'report.PDF', size: 10 })).toEqual({ kind: 'pdf' });
    expect(classifyUploadFile({ name: 'report.pdf', size: MAX_PDF_GUARD_BYTES })).toEqual({ kind: 'pdf' });
    expect(classifyUploadFile({ name: 'big.pdf', size: MAX_PDF_GUARD_BYTES + 1 })).toEqual({
      kind: 'unsupported',
      reason: 'oversized',
    });
  });

  test('a .docx or .xlsx is an Office document, up to its own size cap', () => {
    expect(classifyUploadFile({ name: 'letter.DOCX', size: 10 })).toEqual({ kind: 'office', officeFormat: 'docx' });
    expect(classifyUploadFile({ name: 'sheet.xlsx', size: MAX_OFFICE_GUARD_BYTES })).toEqual({
      kind: 'office',
      officeFormat: 'xlsx',
    });
    expect(classifyUploadFile({ name: 'big.docx', size: MAX_OFFICE_GUARD_BYTES + 1 })).toEqual({
      kind: 'unsupported',
      reason: 'oversized',
    });
  });

  test('a supported type over the cap is oversized', () => {
    expect(classifyUploadFile({ name: 'big.txt', size: MAX_FILE_GUARD_BYTES + 1 })).toEqual({
      kind: 'unsupported',
      reason: 'oversized',
    });
    expect(classifyUploadFile({ name: 'ok.txt', size: MAX_FILE_GUARD_BYTES })).toEqual({
      kind: 'text',
      format: 'txt',
    });
  });

  test('with bytes, runs the content check and returns the decoded text', () => {
    const bytes = utf8('name\nJane Doe\n', true);
    const result = classifyUploadFile({ name: 'people.csv', size: bytes.length }, bytes);

    expect(result.kind).toBe('text');
    if (result.kind !== 'text') return;
    expect(result.format).toBe('csv');
    expect(result.decoded?.text).toBe('name\nJane Doe\n');
    expect(result.decoded?.encoding).toBe('utf-8');
  });

  test('a text extension with binary or undecodable content is unsupported', () => {
    const binary = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]);
    const latin1 = Uint8Array.from([0x63, 0x61, 0x66, 0xe9]);

    expect(classifyUploadFile({ name: 'fake.txt', size: binary.length }, binary)).toEqual({
      kind: 'unsupported',
      reason: 'binary',
    });
    expect(classifyUploadFile({ name: 'export.csv', size: latin1.length }, latin1)).toEqual({
      kind: 'unsupported',
      reason: 'encoding',
    });
  });

  test('bytes over the cap are oversized even when the reported size is not', () => {
    const big = new Uint8Array(MAX_FILE_GUARD_BYTES + 1).fill(0x61);

    expect(classifyUploadFile({ name: 'big.txt', size: 10 }, big)).toEqual({
      kind: 'unsupported',
      reason: 'oversized',
    });
  });
});
