import {
  extractDocx,
  extractXlsx,
  prepareDocxRewrite,
  prepareXlsxRewrite,
  readZipEntries,
  writeZipEntries,
} from '../../../src/shared/file-formats';
import { packageBytes, wordDocument, xlsxBytes } from './office-fixtures';

describe('writeZipEntries', () => {
  test('round-trips UTF-8 entry names and binary payloads with readZipEntries', async () => {
    const encoder = new TextEncoder();
    const zip = writeZipEntries([
      { name: 'hello.txt', data: encoder.encode('Hello Zoë Müller') },
      { name: 'nested/data.bin', data: Uint8Array.from([0, 1, 2, 253, 254, 255]) },
    ]);

    const read = await readZipEntries(zip, () => true);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.entryNames).toEqual(['hello.txt', 'nested/data.bin']);
    expect(new TextDecoder().decode(read.entries.get('hello.txt'))).toBe('Hello Zoë Müller');
    expect(read.entries.get('nested/data.bin')).toEqual(Uint8Array.from([0, 1, 2, 253, 254, 255]));
  });
});

describe('prepareDocxRewrite (Phase 2b)', () => {
  test('rewrites split runs in place, preserves formatting tags, and strips docProps metadata', async () => {
    const docx = packageBytes({
      '[Content_Types].xml': '<Types/>',
      'docProps/core.xml': '<cp:coreProperties><dc:creator>Jane Doe</dc:creator></cp:coreProperties>',
      'docProps/app.xml': '<Properties><Company>Secret Corp</Company></Properties>',
      'word/styles.xml': '<w:styles><w:style w:styleId="Heading1"/></w:styles>',
      'word/document.xml': wordDocument(
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>Client: </w:t></w:r><w:r><w:t>Jane </w:t></w:r><w:r><w:t>Doe</w:t></w:r></w:p>',
      ),
    });

    const prepared = await prepareDocxRewrite(docx);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.plan.segments.map((s) => s.value)).toEqual(['Client: Jane Doe']);

    const rewritten = prepared.plan.rebuild([
      {
        segmentIndex: 0,
        value: 'Client: [PERSON_1]',
        insertions: [{ sourceStart: 8, sourceEnd: 16, outStart: 8, outEnd: 18, replacement: '[PERSON_1]' }],
      },
    ]);

    // Verify rewritten package is a valid DOCX with zero leaked PII or metadata,
    // and that the bold label run kept its formatting without absorbing the rest of the line.
    const extracted = await extractDocx(rewritten);
    expect(extracted.ok && extracted.text).toBe('# Client: [PERSON_1]\n');

    const raw = await readZipEntries(rewritten, () => true);
    expect(raw.ok).toBe(true);
    if (!raw.ok) return;
    const decoder = new TextDecoder();
    const docXml = decoder.decode(raw.entries.get('word/document.xml'));
    expect(docXml).toContain('<w:r><w:rPr><w:b/></w:rPr><w:t>Client: </w:t></w:r>');
    expect(docXml).toContain('<w:t xml:space="preserve">[PERSON_1]</w:t>');
    expect(docXml).not.toContain('Jane');
    expect(decoder.decode(raw.entries.get('docProps/core.xml'))).not.toContain('Jane Doe');
    expect(decoder.decode(raw.entries.get('docProps/app.xml'))).not.toContain('Secret Corp');
  });

  test('falls back to text export for media, tracked changes, hidden runs, or external rels', async () => {
    const withMedia = packageBytes({
      'word/document.xml': wordDocument('<w:p><w:r><w:t>Hello</w:t></w:r></w:p>'),
      'word/media/image1.png': 'PNG',
    });
    expect(await prepareDocxRewrite(withMedia)).toEqual({ ok: false, reason: 'fallback-text' });

    const withDel = packageBytes({
      'word/document.xml': wordDocument('<w:p><w:r><w:t>Keep</w:t></w:r><w:del><w:r><w:delText>Old</w:delText></w:r></w:del></w:p>'),
    });
    expect(await prepareDocxRewrite(withDel)).toEqual({ ok: false, reason: 'fallback-text' });

    const withVanish = packageBytes({
      'word/document.xml': wordDocument('<w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>Hidden</w:t></w:r></w:p>'),
    });
    expect(await prepareDocxRewrite(withVanish)).toEqual({ ok: false, reason: 'fallback-text' });

    const withExternalLink = packageBytes({
      'word/document.xml': wordDocument('<w:p><w:r><w:t>Email</w:t></w:r></w:p>'),
      'word/_rels/document.xml.rels':
        '<Relationships><Relationship Id="rId1" Target="mailto:jane@example.com" TargetMode="External"/></Relationships>',
    });
    expect(await prepareDocxRewrite(withExternalLink)).toEqual({ ok: false, reason: 'fallback-text' });
  });

  test('refuses macro-enabled packages as invalid-office', async () => {
    const macro = packageBytes({
      'word/document.xml': wordDocument('<w:p><w:r><w:t>Hello</w:t></w:r></w:p>'),
      'word/vbaProject.bin': 'macro',
    });
    expect(await prepareDocxRewrite(macro)).toEqual({ ok: false, reason: 'invalid-office' });
  });
});

describe('prepareXlsxRewrite (Phase 2b)', () => {
  test('rewrites worksheet names, shared strings, inline strings, and numeric cells in place while stripping metadata', async () => {
    const xlsx = xlsxBytes(
      [
        {
          name: 'Jane Doe',
          rows:
            '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>jane@example.com</t></is></c><c r="C1" s="2"><v>4930123456</v></c></row>',
        },
      ],
      ['<t>Jane Doe</t>'],
      { 'docProps/core.xml': '<cp:coreProperties><dc:creator>Alice</dc:creator></cp:coreProperties>' },
    );

    const prepared = await prepareXlsxRewrite(xlsx);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.plan.segments.map((s) => s.value)).toEqual(['Jane Doe', 'Jane Doe', 'jane@example.com', '4930123456']);

    const rewritten = prepared.plan.rebuild([
      { segmentIndex: 0, value: '[PERSON_1]' },
      { segmentIndex: 1, value: '[PERSON_1]' },
      { segmentIndex: 2, value: '[EMAIL_1]' },
      { segmentIndex: 3, value: '[PHONE_1]' },
    ]);

    const extracted = await extractXlsx(rewritten);
    expect(extracted.ok && extracted.text).toBe('[PERSON_1],[EMAIL_1],[PHONE_1]\n');

    const raw = await readZipEntries(rewritten, () => true);
    expect(raw.ok).toBe(true);
    if (!raw.ok) return;
    const decoder = new TextDecoder();
    expect(decoder.decode(raw.entries.get('docProps/core.xml'))).not.toContain('Alice');
    const wbXml = decoder.decode(raw.entries.get('xl/workbook.xml'));
    expect(wbXml).toContain('name="PERSON_1"');
    expect(wbXml).not.toContain('Jane Doe');
    const sheetXml = decoder.decode(raw.entries.get('xl/worksheets/sheet1.xml'));
    expect(sheetXml).toContain('s="2"');
    expect(sheetXml).not.toContain('4930123456');
  });

  test('falls back to text export for formulas, hidden sheets/rows, or pivot caches', async () => {
    const withFormula = xlsxBytes([
      { name: 'Calc', rows: '<row r="1"><c r="A1"><f>1+1</f><v>2</v></c></row>' },
    ]);
    expect(await prepareXlsxRewrite(withFormula)).toEqual({ ok: false, reason: 'fallback-text' });

    const withHiddenSheet = xlsxBytes([
      { name: 'Visible', rows: '<row r="1"><c r="A1" t="inlineStr"><is><t>ok</t></is></c></row>' },
      { name: 'Secret', state: 'hidden', rows: '<row r="1"><c r="A1" t="inlineStr"><is><t>x</t></is></c></row>' },
    ]);
    expect(await prepareXlsxRewrite(withHiddenSheet)).toEqual({ ok: false, reason: 'fallback-text' });

    const withHiddenRow = xlsxBytes([
      { name: 'S', rows: '<row r="1" hidden="1"><c r="A1" t="inlineStr"><is><t>secret</t></is></c></row>' },
    ]);
    expect(await prepareXlsxRewrite(withHiddenRow)).toEqual({ ok: false, reason: 'fallback-text' });

    const withPivot = xlsxBytes(
      [{ name: 'S', rows: '<row r="1"><c r="A1" t="inlineStr"><is><t>ok</t></is></c></row>' }],
      [],
      { 'xl/pivotCache/pivotCacheDefinition1.xml': '<pivotCacheDefinition/>' },
    );
    expect(await prepareXlsxRewrite(withPivot)).toEqual({ ok: false, reason: 'fallback-text' });
  });

  test('ignores empty self-closing <definedNames/> and <headerFooter/> containers', async () => {
    const wb =
      '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets><definedNames/></workbook>';
    const rels =
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>';
    const sheet =
      '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Hannah Klein</t></is></c></row></sheetData><headerFooter/></worksheet>';
    const pkg = packageBytes({
      'xl/workbook.xml': wb,
      'xl/_rels/workbook.xml.rels': rels,
      'xl/worksheets/sheet1.xml': sheet,
    });

    const prepared = await prepareXlsxRewrite(pkg);
    expect(prepared.ok).toBe(true);
  });
});
