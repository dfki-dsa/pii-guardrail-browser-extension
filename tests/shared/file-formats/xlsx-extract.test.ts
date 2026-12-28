import { extractXlsx, MAX_XLSX_ROWS } from '../../../src/shared/file-formats/xlsx-extract';
import { packageBytes, xlsxBytes } from './office-fixtures';

describe('extractXlsx', () => {
  test('one sheet becomes RFC 4180 CSV: shared and rich strings, inline strings, numbers, booleans, cached formula results', async () => {
    const shared = [
      '<t>Name</t>',
      '<r><t>Jane</t></r><r><t xml:space="preserve"> Doe</t></r>',
      '<t>漢字</t><rPh sb="0" eb="2"><t>かんじ</t></rPh>',
      '<t>a, "b"</t>',
    ];
    const rows =
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>Email</t></is></c><c r="D1" t="s"><v>3</v></c></row>' +
      '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="str"><f>CONCAT(A2,"@x")</f><v>jane@example.com</v></c><c r="C2"><v>42.5</v></c><c r="D2" t="b"><v>1</v></c><c r="E2"/></row>' +
      '<row r="3"><c r="A3" t="s"><v>2</v></c><c r="C3" t="e"><v>#DIV/0!</v></c><c r="D3" t="b"><v>0</v></c></row>' +
      '<row r="4"/>';

    const result = await extractXlsx(xlsxBytes([{ name: 'People', rows }], shared));

    if (!result.ok) throw new Error(result.reason);
    expect(result).toMatchObject({ format: 'csv', extension: '.csv', mimeType: 'text/csv' });
    expect(result.text).toBe('Name,Email,,"a, ""b"""\nJane Doe,jane@example.com,42.5,TRUE\n漢字,,#DIV/0!,FALSE\n');
  });

  test('cells without a reference take the next column; a blank row in the middle is kept', async () => {
    const rows =
      '<row><c t="inlineStr"><is><t>a</t></is></c><c t="inlineStr"><is><t>b</t></is></c></row>' +
      '<row/>' +
      '<row><c r="B3" t="inlineStr"><is><t>c</t></is></c></row>';

    const result = await extractXlsx(xlsxBytes([{ name: 'S', rows }]));

    expect(result.ok && result.text).toBe('a,b\n,\n,c\n');
  });

  test('several sheets become Markdown with one table per sheet; hidden sheets are left out', async () => {
    const cell = (ref: string, text: string): string => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
    const result = await extractXlsx(
      xlsxBytes([
        { name: 'First', rows: `<row>${cell('A1', 'h1')}${cell('B1', 'h2')}</row><row>${cell('A2', 'x|y')}</row>` },
        { name: 'Secret', rows: `<row>${cell('A1', 'hidden')}</row>`, state: 'hidden' },
        { name: 'Very secret', rows: `<row>${cell('A1', 'very hidden')}</row>`, state: 'veryHidden' },
        { name: 'Second', rows: `<row>${cell('A1', 'only')}</row>`, target: '/xl/worksheets/other.xml' },
        { name: 'Blank', rows: '<row><c r="A1"/></row>' },
      ]),
    );

    if (!result.ok) throw new Error(result.reason);
    expect(result).toMatchObject({ format: 'md', extension: '.md', mimeType: 'text/markdown' });
    expect(result.text).toBe(
      '## First\n\n| h1 | h2 |\n| --- | --- |\n| x\\|y |  |\n\n## Second\n\n| only |\n| --- |\n',
    );
    expect(result.text).not.toContain('hidden');
  });

  test('refuses macros, a missing workbook, and a workbook with no values', async () => {
    const empty = xlsxBytes([{ name: 'S', rows: '<row><c r="A1"/></row>' }]);

    expect(await extractXlsx(xlsxBytes([{ name: 'S', rows: '' }], [], { 'xl/vbaProject.bin': 'macro' }))).toEqual({
      ok: false,
      reason: 'invalid-office',
    });
    expect(await extractXlsx(packageBytes({ 'word/document.xml': '<x/>' }))).toEqual({
      ok: false,
      reason: 'invalid-office',
    });
    expect(await extractXlsx(empty)).toEqual({ ok: false, reason: 'empty-office' });
  });

  test('a sheet past the column or row cap is oversized', async () => {
    const wide = xlsxBytes([{ name: 'S', rows: '<row><c r="ZZ1" t="inlineStr"><is><t>x</t></is></c></row>' }]);
    const tall = xlsxBytes([{ name: 'S', rows: '<row><c><v>1</v></c></row>'.repeat(MAX_XLSX_ROWS + 1) }]);

    expect(await extractXlsx(wide)).toEqual({ ok: false, reason: 'oversized' });
    expect(await extractXlsx(tall)).toEqual({ ok: false, reason: 'oversized' });
  });

  test('omitted empty rows are preserved using the row r attribute', async () => {
    const rows =
      '<row r="1"><c r="A1" t="inlineStr"><is><t>Header</t></is></c></row>' +
      '<row r="3"><c r="A3" t="inlineStr"><is><t>RowThree</t></is></c></row>';

    const result = await extractXlsx(xlsxBytes([{ name: 'Gaps', rows }]));

    expect(result.ok && result.text).toBe('Header\n\nRowThree\n');
  });

  test('decodes SpreadsheetML _xHHHH_ escapes in shared, inline, and cached formula strings without double-decoding', async () => {
    const shared = ['<t>Jane_x0020_Doe</t>', '<t>literal_x005F_x000A_keep</t>'];
    const rows =
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
      '<row r="2"><c r="A2" t="inlineStr"><is><t>a_x000A_b</t></is></c><c r="B2" t="str"><v>ok_x0041_</v></c></row>';

    const result = await extractXlsx(xlsxBytes([{ name: 'Escapes', rows }], shared));

    expect(result.ok && result.text).toBe('Jane Doe,literal_x000A_keep\n"a\nb",okA\n');
  });

  test('skips hidden rows and hidden columns', async () => {
    const sheetXml =
      '<?xml version="1.0"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<cols><col min="2" max="2" hidden="1"/></cols>' +
      '<sheetData>' +
      '<row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c><c r="B1" t="inlineStr"><is><t>SecretCol</t></is></c><c r="C1" t="inlineStr"><is><t>Role</t></is></c></row>' +
      '<row r="2" hidden="1"><c r="A2" t="inlineStr"><is><t>HiddenRow</t></is></c><c r="B2" t="inlineStr"><is><t>HiddenCell</t></is></c><c r="C2" t="inlineStr"><is><t>HiddenRole</t></is></c></row>' +
      '<row r="3"><c r="A3" t="inlineStr"><is><t>Ada</t></is></c><c r="B3" t="inlineStr"><is><t>SSN-999</t></is></c><c r="C3" t="inlineStr"><is><t>Eng</t></is></c></row>' +
      '</sheetData></worksheet>';
    const workbook =
      '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>';
    const rels =
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>';

    const result = await extractXlsx(
      packageBytes({ 'xl/workbook.xml': workbook, 'xl/_rels/workbook.xml.rels': rels, 'xl/worksheets/sheet1.xml': sheetXml }),
    );

    expect(result.ok && result.text).toBe('Name,Role\nAda,Eng\n');
  });

  test('rejects shared-string amplification and wide sparse grids before exhausting memory', async () => {
    const big = 'A'.repeat(20_000);
    // 100 cells referencing one 20 KB shared string = 2 MB expanded from a tiny XML sheet.
    const amplifiedRows = Array.from(
      { length: 100 },
      (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="s"><v>0</v></c></row>`,
    ).join('');
    expect(await extractXlsx(xlsxBytes([{ name: 'Amp', rows: amplifiedRows }], [`<t>${big}</t>`]))).toEqual({
      ok: false,
      reason: 'oversized',
    });

    // Sparse wide grid: 4,000 rows × 300 columns = 1.2M commas in CSV output even with 1 cell at col 300.
    const sparseWide =
      `<row r="1"><c r="KN1" t="inlineStr"><is><t>x</t></is></c></row>` +
      `<row r="4000"><c r="A4000" t="inlineStr"><is><t>y</t></is></c></row>`;
    expect(await extractXlsx(xlsxBytes([{ name: 'Sparse', rows: sparseWide }]))).toEqual({
      ok: false,
      reason: 'oversized',
    });
  });

  test('trailing empty formatted and hidden rows do not trigger oversized', async () => {
    const rows =
      '<row r="1"><c r="SR1" t="inlineStr"><is><t>x</t></is></c></row>' +
      '<row r="3000"/>' +
      '<row r="3001" hidden="1"><c r="A3001" t="inlineStr"><is><t>secret</t></is></c></row>';

    const result = await extractXlsx(xlsxBytes([{ name: 'Trailing', rows }]));

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text.endsWith(',x\n')).toBe(true);
      expect(result.text).not.toContain('secret');
    }
  });
});
