import { DEFAULT_SETTINGS } from '../../../src/shared/constants';
import { EntityMap } from '../../../src/shared/entity-map';
import { decodeTextBytes } from '../../../src/shared/file-formats';
import type { SegmentSpan } from '../../../src/shared/file-formats';
import {
  cloneVault,
  createRuntimeDetect,
  encodeBase64Bytes,
  prepareFileFromBytes,
  prepareOfficeFromBytes,
  preparePdfFromBytes,
  restorePreparedFile,
  sanitizePreparedFile,
  toOutputFile,
  unsupportedReasonText,
  type PreparedFile,
} from '../../../src/shared/file-review/file-pipeline';
import { findManualSpans } from '../../../src/shared/file-review/review-groups';
import { emptyVaultData, updateRecord } from '../../../src/shared/identity-vault';
import { packageBytes, wordDocument, xlsxBytes } from '../file-formats/office-fixtures';

function bytes(text: string, bom = false): Uint8Array {
  const body = new TextEncoder().encode(text);
  return bom ? Uint8Array.from([0xef, 0xbb, 0xbf, ...body]) : body;
}

function prepared(name: string, text: string, bom = false): PreparedFile {
  const data = bytes(text, bom);
  const result = prepareFileFromBytes({ name, type: 'text/plain', size: data.length, lastModified: 1234 }, data);
  if (result.kind !== 'ready') throw new Error(`expected a readable file, got ${result.kind}`);
  return result.file;
}

function spans(file: PreparedFile, needle: string): SegmentSpan[] {
  return findManualSpans(file.segments, needle, 'PERSON', []);
}

describe('prepareFileFromBytes', () => {
  test('decodes, parses and adds the file name as a segment', () => {
    const file = prepared('Jane_Doe.csv', 'id,name\n1,Jane Doe\n', true);

    expect(file.format).toBe('csv');
    expect(file.decoded.text).toBe('id,name\n1,Jane Doe\n');
    expect(file.segments).toHaveLength(5);
    expect(file.filenameSegmentIndex).toBe(4);
    expect(file.lastModified).toBe(1234);
  });

  test('reports what it cannot read without guessing', () => {
    const descriptor = (name: string, size = 4) => ({ name, type: '', size, lastModified: 0 });

    expect(prepareFileFromBytes(descriptor('photo.png'), bytes('x'))).toEqual({ kind: 'image' });
    expect(prepareFileFromBytes(descriptor('report.pdf'), bytes('%PDF'))).toEqual({
      kind: 'unsupported',
      reason: 'unsupported-type',
    });
    expect(prepareFileFromBytes(descriptor('fake.txt'), Uint8Array.from([0x61, 0x00]))).toEqual({
      kind: 'unsupported',
      reason: 'binary',
    });
    expect(prepareFileFromBytes(descriptor('latin.csv'), Uint8Array.from([0x63, 0xe9]))).toEqual({
      kind: 'unsupported',
      reason: 'encoding',
    });
    // An Office package is converted by `prepareOfficeFromBytes`, not read here.
    expect(prepareFileFromBytes(descriptor('report.docx'), bytes('PK'))).toEqual({
      kind: 'unsupported',
      reason: 'unsupported-type',
    });
  });
});

describe('prepareOfficeFromBytes', () => {
  const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  const descriptor = (name: string, data: Uint8Array) => ({ name, type: DOCX, size: data.length, lastModified: 1234 });

  test('an allowlisted .docx is rewritten in place (keeping .docx), while one with media falls back to .md', async () => {
    const simple = packageBytes({
      'word/document.xml': wordDocument('<w:p><w:r><w:t>Call </w:t></w:r><w:r><w:t>Jane Doe</w:t></w:r></w:p>'),
    });

    const inPlace = await prepareOfficeFromBytes(descriptor('Jane_Doe_report.docx', simple), 'docx', simple);
    if (inPlace.kind !== 'ready') throw new Error(`expected a readable file, got ${inPlace.kind}`);
    expect(inPlace.file.name).toBe('Jane_Doe_report.docx');
    expect(inPlace.file.officeRewrite?.sourceFormat).toBe('docx');
    expect(inPlace.file.convertedFrom).toBeUndefined();

    const sanitizedInPlace = sanitizePreparedFile(inPlace.file, spans(inPlace.file, 'Jane Doe'), {
      defaultMode: 'placeholder',
    });
    if (!sanitizedInPlace.ok) throw new Error(sanitizedInPlace.reason);
    expect(sanitizedInPlace.filename).toBe('[PERSON_1]_report.docx');
    const outputInPlace = toOutputFile(inPlace.file, sanitizedInPlace);
    expect(outputInPlace.name).toBe('[PERSON_1]_report.docx');
    expect(outputInPlace.type).toBe(DOCX);

    const withMedia = packageBytes({
      'word/document.xml': wordDocument('<w:p><w:r><w:t>Call </w:t></w:r><w:r><w:t>Jane Doe</w:t></w:r></w:p>'),
      'word/media/image1.png': 'PNG',
    });

    const result = await prepareOfficeFromBytes(descriptor('Jane_Doe_report.docx', withMedia), 'docx', withMedia);
    if (result.kind !== 'ready') throw new Error(`expected a readable file, got ${result.kind}`);
    const file = result.file;
    expect(file.name).toBe('Jane_Doe_report.md');
    expect(file.format).toBe('md');
    expect(file.mimeType).toBe('text/markdown');
    expect(file.lastModified).toBe(1234);
    expect(file.decoded).toEqual({ kind: 'text', text: 'Call Jane Doe\n', encoding: 'utf-8', bom: new Uint8Array(0) });
    expect(file.convertedFrom).toEqual({ sourceFormat: 'docx', sourceName: 'Jane_Doe_report.docx' });
    expect(file.filenameSegmentIndex).toBe(1);

    const sanitized = sanitizePreparedFile(file, spans(file, 'Jane Doe'), { defaultMode: 'placeholder' });
    if (!sanitized.ok) throw new Error(sanitized.reason);
    expect(sanitized.text).toBe('Call [PERSON_1]\n');
    expect(sanitized.filename).toBe('[PERSON_1]_report.md');
    const output = toOutputFile(file, sanitized);
    expect(output.name).toBe('[PERSON_1]_report.md');
    expect(output.type).toBe('text/markdown');
  });

  test('an allowlisted .xlsx is rewritten in place, while one with a formula falls back to CSV', async () => {
    const simple = xlsxBytes([
      {
        name: 'People',
        rows:
          '<row><c r="A1" t="inlineStr"><is><t>name</t></is></c><c r="B1" t="inlineStr"><is><t>email</t></is></c></row>' +
          '<row><c r="A2" t="inlineStr"><is><t>Jane Doe</t></is></c><c r="B2" t="inlineStr"><is><t>jane@example.com</t></is></c></row>',
      },
    ]);

    const inPlace = await prepareOfficeFromBytes({ ...descriptor('people.xlsx', simple), type: '' }, 'xlsx', simple);
    if (inPlace.kind !== 'ready') throw new Error(`expected a readable file, got ${inPlace.kind}`);
    expect(inPlace.file.name).toBe('people.xlsx');
    expect(inPlace.file.officeRewrite?.sourceFormat).toBe('xlsx');
    expect(inPlace.file.segments.map((segment) => segment.value)).toEqual(['People', 'name', 'email', 'Jane Doe', 'jane@example.com', 'people']);

    const withFormula = xlsxBytes([
      {
        name: 'People',
        rows:
          '<row><c r="A1" t="inlineStr"><is><t>name</t></is></c><c r="B1" t="inlineStr"><is><t>email</t></is></c></row>' +
          '<row><c r="A2" t="inlineStr"><is><t>Jane Doe</t></is></c><c r="B2" t="inlineStr"><is><t>jane@example.com</t></is></c><c r="C2"><f>1+1</f><v>2</v></c></row>',
      },
    ]);

    const result = await prepareOfficeFromBytes({ ...descriptor('people.xlsx', withFormula), type: '' }, 'xlsx', withFormula);
    if (result.kind !== 'ready') throw new Error(`expected a readable file, got ${result.kind}`);
    expect(result.file.name).toBe('people.csv');
    expect(result.file.format).toBe('csv');
    expect(result.file.mimeType).toBe('text/csv');
    expect(result.file.decoded.text).toBe('name,email,\nJane Doe,jane@example.com,2\n');
    expect(result.file.doc.fallbackPlainText).toBe(false);

    const sanitized = sanitizePreparedFile(result.file, spans(result.file, 'Jane Doe'), { defaultMode: 'placeholder' });
    expect(sanitized.ok && sanitized.text).toBe('name,email,\n[PERSON_1],jane@example.com,2\n');
  });

  test('what cannot be converted is reported with a reason that has words', async () => {
    const macro = packageBytes({ 'word/document.xml': wordDocument('<w:p><w:r><w:t>x</w:t></w:r></w:p>'), 'word/vbaProject.bin': '' });
    const empty = packageBytes({ 'word/document.xml': wordDocument('') });
    const ole = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

    expect(await prepareOfficeFromBytes(descriptor('m.docx', macro), 'docx', macro)).toEqual({ kind: 'unsupported', reason: 'invalid-office' });
    expect(await prepareOfficeFromBytes(descriptor('e.docx', empty), 'docx', empty)).toEqual({ kind: 'unsupported', reason: 'empty-office' });
    expect(await prepareOfficeFromBytes(descriptor('p.xlsx', ole), 'xlsx', ole)).toEqual({ kind: 'unsupported', reason: 'encrypted' });
    expect(unsupportedReasonText('invalid-office')).toContain('macros');
    expect(unsupportedReasonText('empty-office')).toContain('no readable text');
    expect(unsupportedReasonText('encrypted')).toContain('password');
  });
});

describe('sanitizePreparedFile', () => {
  test('rebuilds the file in its own encoding and renames it, on a copy of the vault', () => {
    const file = prepared('Jane_Doe.csv', 'id,name\n1,Jane Doe\n', true);
    const vault = emptyVaultData();
    const result = sanitizePreparedFile(file, spans(file, 'Jane Doe'), { vault, defaultMode: 'placeholder' });

    if (!result.ok) throw new Error(result.reason);
    expect(result.text).toBe('id,name\n1,[PERSON_1]\n');
    expect(result.filename).toBe('[PERSON_1].csv');
    expect(Array.from(result.bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const decoded = decodeTextBytes(result.bytes);
    expect(decoded.kind === 'text' && decoded.text).toBe(result.text);
    expect(result.tokens).toEqual(['[PERSON_1]']);
    expect(result.replacedCount).toBe(2);
    // The caller's vault is untouched; the copy holds the new record.
    expect(vault.records).toEqual([]);
    expect(result.vault?.records.map((record) => record.placeholder)).toEqual(['[PERSON_1]']);
    expect(result.recordsCreated).toHaveLength(1);
  });

  test('a file that fails its equivalence check changes neither the vault nor the map', () => {
    const file = prepared('keys.json', '{"Jane Doe": 1, "jane doe": 2}');
    const vault = emptyVaultData();
    const map = new EntityMap();
    const collision = [...spans(file, 'Jane Doe')];
    expect(collision).toHaveLength(2);

    const result = sanitizePreparedFile(file, collision, { vault, defaultMode: 'placeholder', entityMap: map });

    expect(result.ok).toBe(false);
    expect(vault.records).toEqual([]);
    expect(vault.counters).toEqual({});
    expect(map.size).toBe(0);
  });

  test('with the vault off, numbering continues from a copy of the conversation map', () => {
    const file = prepared('note.txt', 'Call Jane Doe.');
    const map = new EntityMap({ '[PERSON_1]': 'Someone Else' });
    const result = sanitizePreparedFile(file, spans(file, 'Jane Doe'), { defaultMode: 'placeholder', entityMap: map });

    if (!result.ok) throw new Error(result.reason);
    expect(result.text).toBe('Call [PERSON_2].');
    expect(result.vault).toBeUndefined();
    expect(map.size).toBe(1);
    expect(result.entityMap.toStored()).toEqual({ '[PERSON_1]': 'Someone Else', '[PERSON_2]': 'Jane Doe' });
  });

  test('toOutputFile keeps the original type and timestamp', async () => {
    const file = prepared('note.txt', 'Call Jane Doe.');
    const result = sanitizePreparedFile(file, spans(file, 'Jane Doe'), { defaultMode: 'placeholder' });
    if (!result.ok) throw new Error(result.reason);

    const output = toOutputFile(file, result);

    expect(output.name).toBe('note.txt');
    expect(output.type).toBe('text/plain');
    expect(output.lastModified).toBe(1234);
    expect(output.size).toBe(result.bytes.length);
  });
});

describe('cloneVault', () => {
  test('is a deep copy', () => {
    const vault = emptyVaultData();
    const copy = cloneVault(vault);
    copy.counters.PERSON = 3;
    copy.records.push({} as never);

    expect(vault).toEqual(emptyVaultData());
  });
});

describe('restorePreparedFile', () => {
  function sanitizedThenVault(name: string, text: string, needle: string) {
    const original = prepared(name, text);
    const result = sanitizePreparedFile(original, spans(original, needle), {
      vault: emptyVaultData(),
      defaultMode: 'placeholder',
    });
    if (!result.ok || !result.vault) throw new Error('setup failed');
    return { sanitizedText: result.text, sanitizedName: result.filename, vault: result.vault };
  }

  test('puts originals back in a text file and its name', () => {
    const { sanitizedText, sanitizedName, vault } = sanitizedThenVault(
      'Jane_Doe_notes.txt',
      'Dear Jane Doe,\r\nthanks.\r\n',
      'Jane Doe',
    );
    expect(sanitizedName).toBe('[PERSON_1]_notes.txt');

    const restored = restorePreparedFile(prepared(sanitizedName, sanitizedText), vault);

    if (!restored.ok) throw new Error(restored.reason);
    expect(restored.text).toBe('Dear Jane Doe,\r\nthanks.\r\n');
    expect(restored.filename).toBe('Jane Doe_notes.txt');
    expect(restored.restoredSegments).toBe(2);
  });

  test('restores JSON value by value and keeps it valid when the original needs escaping', () => {
    const vault = emptyVaultData();
    const source = prepared('in.json', '{"who": "Jane \\"JD\\" Doe"}');
    const sanitized = sanitizePreparedFile(source, spans(source, 'Jane "JD" Doe'), { vault, defaultMode: 'placeholder' });
    if (!sanitized.ok || !sanitized.vault) throw new Error('setup failed');
    expect(sanitized.text).toBe('{"who": "[PERSON_1]"}');

    const modelOutput = prepared('out.json', '{"summary": "[PERSON_1] agreed", "n": 2}');
    const restored = restorePreparedFile(modelOutput, sanitized.vault);

    if (!restored.ok) throw new Error(restored.reason);
    expect(JSON.parse(restored.text)).toEqual({ summary: 'Jane "JD" Doe agreed', n: 2 });
    expect(restored.restoredSegments).toBe(1);
  });

  test('restores a CSV cell and quotes it when the original holds the delimiter', () => {
    const vault = emptyVaultData();
    const source = prepared('in.csv', 'id,name\n1,"Doe, Jane"\n');
    const sanitized = sanitizePreparedFile(source, spans(source, 'Doe, Jane'), { vault, defaultMode: 'placeholder' });
    if (!sanitized.ok || !sanitized.vault) throw new Error('setup failed');

    const restored = restorePreparedFile(prepared('out.csv', 'id,name,ok\n1,[PERSON_1],yes\n'), sanitized.vault);

    if (!restored.ok) throw new Error(restored.reason);
    expect(restored.text).toBe('id,name,ok\n1,"Doe, Jane",yes\n');
  });

  test.each(['+49 30 1234567', '-12.50', '@jane_doe', '=A1'])(
    'restores a CSV cell that starts with a formula character as it was: %s',
    (original) => {
      const sourceText = `name,value\nJane,${original}\n`;
      const source = prepared('in.csv', sourceText);
      const sanitized = sanitizePreparedFile(source, findManualSpans(source.segments, original, 'PHONE', []), {
        vault: emptyVaultData(),
        defaultMode: 'placeholder',
      });
      if (!sanitized.ok || !sanitized.vault) throw new Error('setup failed');
      expect(sanitized.text).toBe('name,value\nJane,[PHONE_1]\n');

      const restored = restorePreparedFile(prepared('in.csv', sanitized.text), sanitized.vault);

      if (!restored.ok) throw new Error(restored.reason);
      expect(restored.text).toBe(sourceText);
    },
  );

  test('restores placeholders a model rewrote: lower case, a space for the underscore, no brackets', () => {
    const { vault } = sanitizedThenVault('a.txt', 'Jane Doe', 'Jane Doe');
    const mangled = 'person 1 agreed; [person_1] signed; Person_1 left; PERSON 1 stayed.';
    // None of these contain the canonical "PERSON_1" in the form it was emitted.
    expect(mangled).not.toContain('PERSON_1');

    const restored = restorePreparedFile(prepared('reply.txt', mangled), vault);

    if (!restored.ok) throw new Error(restored.reason);
    expect(restored.text).toBe('Jane Doe agreed; Jane Doe signed; Jane Doe left; Jane Doe stayed.');
    expect(restored.restoredSegments).toBe(1);
  });

  test('restores a mangled placeholder inside JSON and CSV values, and in the file name', () => {
    const { vault } = sanitizedThenVault('a.txt', 'Jane Doe', 'Jane Doe');

    const json = restorePreparedFile(prepared('person 1 notes.json', '{"owner": "person 1", "n": 1}'), vault);
    if (!json.ok) throw new Error(json.reason);
    expect(JSON.parse(json.text)).toEqual({ owner: 'Jane Doe', n: 1 });
    expect(json.filename).toBe('Jane Doe notes.json');

    const csv = restorePreparedFile(prepared('out.csv', 'id,owner\n1,[person_1]\n'), vault);
    if (!csv.ok) throw new Error(csv.reason);
    expect(csv.text).toBe('id,owner\n1,Jane Doe\n');
  });

  test('a similar-looking token for another identity is still left alone', () => {
    const { vault } = sanitizedThenVault('a.txt', 'Jane Doe', 'Jane Doe');
    const text = 'person 10 and PERSON_12 and persona 1 are not person-in-the-vault.';

    const restored = restorePreparedFile(prepared('reply.txt', text), vault);

    if (!restored.ok) throw new Error(restored.reason);
    expect(restored.text).toBe(text);
    expect(restored.restoredSegments).toBe(0);
  });

  test('restores a synthetic value that a JSON file spells with \\u and \\/ escapes', () => {
    const { vault } = sanitizedThenVault('a.txt', 'Jane Doe', 'Jane Doe');
    const synthetic = 'https://example.org/Müller';
    updateRecord(vault, vault.records[0].id, { syntheticValue: synthetic });
    updateRecord(vault, vault.records[0].id, { replacementMode: 'synthetic' });

    const raw = '{"link": "https:\\/\\/example.org\\/M\\u00fcller", "n": 1}';
    // The raw file never holds the synthetic value as written in the vault;
    // only the decoded string value does.
    expect(raw).not.toContain(synthetic);
    expect(raw).not.toContain('Müller');
    const file = prepared('reply.json', raw);
    expect(file.segments.some((segment) => segment.value === synthetic)).toBe(true);

    const restored = restorePreparedFile(file, vault);

    if (!restored.ok) throw new Error(restored.reason);
    expect(JSON.parse(restored.text)).toEqual({ link: 'Jane Doe', n: 1 });
    expect(restored.restoredSegments).toBe(1);
  });

  test('restores a synthetic value inside a longer escaped JSON string', () => {
    const { vault } = sanitizedThenVault('a.txt', 'Jane Doe', 'Jane Doe');
    updateRecord(vault, vault.records[0].id, { syntheticValue: 'Zoë Müller' });

    const restored = restorePreparedFile(
      prepared('reply.json', '{"note": "Thanks, Zo\\u00eb M\\u00fcller \\"ZM\\" wrote back."}'),
      vault,
    );

    if (!restored.ok) throw new Error(restored.reason);
    expect(JSON.parse(restored.text)).toEqual({ note: 'Thanks, Jane Doe "ZM" wrote back.' });
  });

  test('a file with nothing the vault knows comes back unchanged', () => {
    const { vault } = sanitizedThenVault('a.txt', 'Jane Doe', 'Jane Doe');
    const restored = restorePreparedFile(prepared('other.txt', 'Nothing to see, [PERSON_99].'), vault);

    if (!restored.ok) throw new Error(restored.reason);
    expect(restored.text).toBe('Nothing to see, [PERSON_99].');
    expect(restored.restoredSegments).toBe(0);
  });

  test('a synthetic value is restored as a whole word only, alongside the placeholder of the same record', () => {
    const { vault } = sanitizedThenVault('a.txt', 'Jane Doe', 'Jane Doe');
    updateRecord(vault, vault.records[0].id, { syntheticValue: 'Jordan' });

    const restored = restorePreparedFile(
      prepared('reply.txt', 'Jordan met [PERSON_1] at the Jordanian border; Jordan’s notes follow.'),
      vault,
    );

    if (!restored.ok) throw new Error(restored.reason);
    expect(restored.text).toBe('Jane Doe met Jane Doe at the Jordanian border; Jane Doe’s notes follow.');
  });

  describe('a synthetic value in the file name', () => {
    /** A vault that knows Jane Doe, with the given stand-in, used in synthetic mode. */
    function vaultWithSynthetic(synthetic: string) {
      const { vault } = sanitizedThenVault('a.txt', 'Jane Doe', 'Jane Doe');
      updateRecord(vault, vault.records[0].id, { syntheticValue: synthetic });
      updateRecord(vault, vault.records[0].id, { replacementMode: 'synthetic' });
      return vault;
    }

    /** Sanitize `name` + `text` with that vault, the way the file left this machine. */
    function sentOut(name: string, text: string, synthetic: string) {
      const vault = vaultWithSynthetic(synthetic);
      const original = prepared(name, text);
      const result = sanitizePreparedFile(original, spans(original, 'Jane Doe'), { vault, defaultMode: 'synthetic' });
      if (!result.ok) throw new Error(result.reason);
      return { vault, name: result.filename, text: result.text };
    }

    const AWKWARD = 'J/P: "Park"';

    test('characters a file name cannot hold went out as underscores, and come back as the original', () => {
      const out = sentOut('notes Jane Doe.txt', 'Ask Jane Doe.', AWKWARD);
      // What sanitizing made of it: the stand-in in the text, its file-name
      // spelling in the name.
      expect(out.text).toBe(`Ask ${AWKWARD}.`);
      expect(out.name).toBe('notes J_P_ _Park_.txt');

      const restored = restorePreparedFile(prepared(out.name, out.text), out.vault);

      if (!restored.ok) throw new Error(restored.reason);
      expect(restored.filename).toBe('notes Jane Doe.txt');
      expect(restored.text).toBe('Ask Jane Doe.');
      expect(restored.restoredSegments).toBe(2);
    });

    test('also when the name is the only place the stand-in appears', () => {
      // Nothing in the body leads to the record: the name alone has to.
      const vault = vaultWithSynthetic(AWKWARD);
      const file = prepared('notes J_P_ _Park_.txt', 'Nothing about anyone in here.');

      const restored = restorePreparedFile(file, vault);

      if (!restored.ok) throw new Error(restored.reason);
      expect(restored.filename).toBe('notes Jane Doe.txt');
      expect(restored.text).toBe('Nothing about anyone in here.');
      expect(restored.restoredSegments).toBe(1);
    });

    test('a stand-in in front of an underscore: `Jordan Park_notes.txt`', () => {
      const out = sentOut('Jane_Doe_notes.txt', 'Dear Jane Doe.', 'Jordan Park');
      expect(out.name).toBe('Jordan Park_notes.txt');

      const restored = restorePreparedFile(prepared(out.name, out.text), out.vault);

      if (!restored.ok) throw new Error(restored.reason);
      expect(restored.filename).toBe('Jane Doe_notes.txt');
      expect(restored.text).toBe('Dear Jane Doe.');
    });

    test('both at once: `J_P_ _Park__notes.txt`', () => {
      const out = sentOut('Jane_Doe_notes.txt', 'Dear Jane Doe.', AWKWARD);
      expect(out.name).toBe('J_P_ _Park__notes.txt');

      const restored = restorePreparedFile(prepared(out.name, 'No names in the body.'), out.vault);

      if (!restored.ok) throw new Error(restored.reason);
      expect(restored.filename).toBe('Jane Doe_notes.txt');
    });

    test('between underscores, and after one', () => {
      const vault = vaultWithSynthetic('Jordan Park');

      const middle = restorePreparedFile(prepared('2024_Jordan Park_notes.txt', 'x'), vault);
      const end = restorePreparedFile(prepared('notes_Jordan Park.txt', 'x'), vault);

      expect(middle.ok && middle.filename).toBe('2024_Jane Doe_notes.txt');
      expect(end.ok && end.filename).toBe('notes_Jane Doe.txt');
    });

    test('an underscore is a boundary, but part of a longer word is still not a match', () => {
      const vault = vaultWithSynthetic('Jordan');

      const restored = restorePreparedFile(prepared('Jordanian_notes.txt', 'x'), vault);
      const other = restorePreparedFile(prepared('notes_Jordanian.txt', 'x'), vault);

      if (!restored.ok || !other.ok) throw new Error('expected both to be readable');
      expect(restored.filename).toBe('Jordanian_notes.txt');
      expect(restored.restoredSegments).toBe(0);
      expect(other.filename).toBe('notes_Jordanian.txt');
    });

    test('in the body of a file an underscore is still part of a word', () => {
      // Only the name is read with underscores as separators.
      const vault = vaultWithSynthetic('Jordan');

      const restored = restorePreparedFile(prepared('reply.txt', 'see Jordan_notes and Jordan.'), vault);

      if (!restored.ok) throw new Error(restored.reason);
      expect(restored.text).toBe('see Jordan_notes and Jane Doe.');
    });

    test('the file-name spelling is not looked for in the body', () => {
      const vault = vaultWithSynthetic(AWKWARD);

      const restored = restorePreparedFile(prepared('notes J_P_ _Park_.txt', 'The variable J_P_ _Park_ is unrelated.'), vault);

      if (!restored.ok) throw new Error(restored.reason);
      expect(restored.filename).toBe('notes Jane Doe.txt');
      expect(restored.text).toBe('The variable J_P_ _Park_ is unrelated.');
    });

    test('an original that a file name cannot hold is made safe on the way back', () => {
      const vault = emptyVaultData();
      const source = prepared('a.txt', 'Team A/B met.');
      const first = sanitizePreparedFile(source, spans(source, 'A/B'), { vault, defaultMode: 'placeholder' });
      if (!first.ok || !first.vault) throw new Error('setup failed');
      updateRecord(first.vault, first.vault.records[0].id, { syntheticValue: 'X:Y' });

      const restored = restorePreparedFile(prepared('report X_Y.txt', 'x'), first.vault);

      if (!restored.ok) throw new Error(restored.reason);
      expect(restored.filename).toBe('report A_B.txt');
    });

    test('a stand-in made only of characters a name cannot hold matches nothing', () => {
      // Its file-name spelling would be `___`: any run of underscores.
      const vault = vaultWithSynthetic('":/');

      const restored = restorePreparedFile(prepared('my___notes.txt', 'x'), vault);

      if (!restored.ok) throw new Error(restored.reason);
      expect(restored.filename).toBe('my___notes.txt');
      expect(restored.restoredSegments).toBe(0);
    });

    test('a spelling two different people share restores neither', () => {
      const vault = emptyVaultData();
      const source = prepared('a.txt', 'Jane Doe wrote to Sam Lee.');
      const first = sanitizePreparedFile(source, spans(source, 'Jane Doe'), { vault, defaultMode: 'placeholder' });
      if (!first.ok || !first.vault) throw new Error('setup failed');
      const second = sanitizePreparedFile(source, spans(source, 'Sam Lee'), { vault: first.vault, defaultMode: 'placeholder' });
      if (!second.ok || !second.vault) throw new Error('setup failed');
      // `A/B` and `A:B` are different stand-ins with one file-name spelling.
      updateRecord(second.vault, second.vault.records[0].id, { syntheticValue: 'A/B' });
      updateRecord(second.vault, second.vault.records[1].id, { syntheticValue: 'A:B' });

      const restored = restorePreparedFile(prepared('memo A_B.txt', 'x'), second.vault);

      if (!restored.ok) throw new Error(restored.reason);
      expect(restored.filename).toBe('memo A_B.txt');
    });

    test('a spelling that is another record’s stand-in as written means that record', () => {
      const vault = emptyVaultData();
      const source = prepared('a.txt', 'Jane Doe wrote to Sam Lee.');
      const first = sanitizePreparedFile(source, spans(source, 'Jane Doe'), { vault, defaultMode: 'placeholder' });
      if (!first.ok || !first.vault) throw new Error('setup failed');
      const second = sanitizePreparedFile(source, spans(source, 'Sam Lee'), { vault: first.vault, defaultMode: 'placeholder' });
      if (!second.ok || !second.vault) throw new Error('setup failed');
      updateRecord(second.vault, second.vault.records[0].id, { syntheticValue: 'A/B' });
      updateRecord(second.vault, second.vault.records[1].id, { syntheticValue: 'A_B' });

      const restored = restorePreparedFile(prepared('memo A_B.txt', 'x'), second.vault);

      if (!restored.ok) throw new Error(restored.reason);
      expect(restored.filename).toBe('memo Sam Lee.txt');
    });
  });

  test('an original that itself contains a synthetic value is not restored twice', () => {
    const vault = emptyVaultData();
    const source = prepared('a.txt', 'Jordan Park wrote to Sam Lee.');
    const first = sanitizePreparedFile(source, spans(source, 'Jordan Park'), { vault, defaultMode: 'placeholder' });
    if (!first.ok || !first.vault) throw new Error('setup failed');
    const second = sanitizePreparedFile(source, spans(source, 'Sam Lee'), { vault: first.vault, defaultMode: 'placeholder' });
    if (!second.ok || !second.vault) throw new Error('setup failed');
    // The second record's stand-in is a word of the first record's original.
    updateRecord(second.vault, second.vault.records[1].id, { syntheticValue: 'Jordan' });

    const restored = restorePreparedFile(prepared('reply.txt', '[PERSON_1] and Jordan agreed.'), second.vault);

    if (!restored.ok) throw new Error(restored.reason);
    expect(restored.text).toBe('Jordan Park and Sam Lee agreed.');
  });
});

describe('createRuntimeDetect', () => {
  const sendMessage = chrome.runtime.sendMessage as jest.Mock;
  const detect = createRuntimeDetect(() => DEFAULT_SETTINGS);

  beforeEach(() => {
    sendMessage.mockReset();
  });

  test('sends one DETECT_PII with its own request id and the settings’ detection options', async () => {
    sendMessage.mockResolvedValue({ type: 'PII_RESULT', payload: { requestId: 'x', spans: [], nerParticipated: true } });

    await detect('window one');
    await detect('window two');

    const [first, second] = sendMessage.mock.calls.map(([message]) => message);
    expect(first.type).toBe('DETECT_PII');
    expect(first.payload.text).toBe('window one');
    expect(first.payload.config.ner_provider).toBe(DEFAULT_SETTINGS.nerProvider);
    expect(first.payload.requestId).not.toBe(second.payload.requestId);
  });

  test('passes spans and NER participation through', async () => {
    const span = { start: 0, end: 4, entity_type: 'PERSON', score: 0.9, text: 'Jane', source: 'ner' };
    sendMessage.mockResolvedValue({ type: 'PII_RESULT', payload: { requestId: 'x', spans: [span], nerParticipated: true } });

    await expect(detect('Jane')).resolves.toEqual({ spans: [span], nerParticipated: true });
  });

  test('NER participation is false unless the answer says true', async () => {
    sendMessage.mockResolvedValue({ type: 'PII_RESULT', payload: { requestId: 'x', spans: [] } });

    await expect(detect('x')).resolves.toEqual({ spans: [], nerParticipated: false });
  });

  test('reads an error from the payload, where the offscreen document puts it', async () => {
    sendMessage.mockResolvedValue({
      type: 'PII_RESULT',
      payload: { requestId: 'x', spans: [], error: 'wasm exploded', nerParticipated: false },
    });

    await expect(detect('x')).resolves.toEqual(expect.objectContaining({ error: 'wasm exploded' }));
  });

  test('reads an error from the top level, where the service worker used to put it', async () => {
    sendMessage.mockResolvedValue({
      type: 'PII_RESULT',
      payload: { requestId: 'x', spans: [] },
      error: 'offscreen document closed',
    });

    await expect(detect('x')).resolves.toEqual(expect.objectContaining({ error: 'offscreen document closed' }));
  });

  test('an empty error string is still an error', async () => {
    sendMessage.mockResolvedValue({ type: 'PII_RESULT', payload: { requestId: 'x', spans: [], error: '' } });

    const result = await detect('x');

    expect(typeof result.error).toBe('string');
    expect(result.error).not.toBe('');
  });

  test('a cancelled or malformed answer is never "no spans"', async () => {
    sendMessage.mockResolvedValueOnce({ type: 'DETECTION_CANCELED', payload: { requestId: 'x' } });
    await expect(detect('x')).resolves.toEqual({ spans: [], canceled: true });

    sendMessage.mockResolvedValueOnce(undefined);
    await expect(detect('x')).resolves.toEqual(expect.objectContaining({ error: expect.any(String) }));

    sendMessage.mockResolvedValueOnce({ type: 'NER_STATUS', payload: {} });
    await expect(detect('x')).resolves.toEqual(expect.objectContaining({ error: expect.any(String) }));
  });

  test('aborting sends CANCEL_DETECTION for the request in flight', async () => {
    const controller = new AbortController();
    let answer: (value: unknown) => void = () => undefined;
    sendMessage.mockImplementation((message: { type: string }) =>
      message.type === 'DETECT_PII'
        ? new Promise((resolve) => {
            answer = resolve;
          })
        : Promise.resolve({ type: 'DETECTION_CANCELED' }),
    );

    const pending = detect('long window', controller.signal);
    await Promise.resolve();
    controller.abort();
    answer({ type: 'DETECTION_CANCELED', payload: { requestId: 'x' } });

    await expect(pending).resolves.toEqual({ spans: [], canceled: true });
    const cancel = sendMessage.mock.calls.map(([message]) => message).find((message) => message.type === 'CANCEL_DETECTION');
    const request = sendMessage.mock.calls[0][0];
    expect(cancel.payload.requestId).toBe(request.payload.requestId);
  });

  test('a rejected message propagates, so the scan fails closed', async () => {
    sendMessage.mockRejectedValue(new Error('Extension context invalidated.'));

    await expect(detect('x')).rejects.toThrow('Extension context invalidated.');
  });
});

describe('preparePdfFromBytes', () => {
  test('converts a PDF to Markdown with convertedFrom metadata and maps failure reasons', async () => {
    const file = { name: 'invoice.pdf', type: 'application/pdf', size: 128, lastModified: 1700000000000 };
    const ready = await preparePdfFromBytes(file, bytes('%PDF-1.7'), async () => ({
      ok: true,
      format: 'md',
      extension: '.md',
      mimeType: 'text/markdown',
      text: 'Hello Jane Doe\n',
    }));

    expect(ready.kind).toBe('ready');
    if (ready.kind === 'ready') {
      expect(ready.file.name).toBe('invoice.md');
      expect(ready.file.format).toBe('md');
      expect(ready.file.mimeType).toBe('text/markdown');
      expect(ready.file.convertedFrom).toEqual({ sourceFormat: 'pdf', sourceName: 'invoice.pdf' });
    }

    const scanned = await preparePdfFromBytes(file, bytes('%PDF-1.7'), async () => ({
      ok: false,
      reason: 'empty-pdf',
    }));
    expect(scanned).toEqual({ kind: 'unsupported', reason: 'empty-pdf' });
    expect(unsupportedReasonText('empty-pdf')).toContain('scanned PDFs');
    expect(unsupportedReasonText('invalid-pdf')).toContain('PDF');

    const sample = Uint8Array.from([0, 1, 2, 253, 254, 255]);
    expect(Buffer.from(encodeBase64Bytes(sample), 'base64')).toEqual(Buffer.from(sample));
  });
});
