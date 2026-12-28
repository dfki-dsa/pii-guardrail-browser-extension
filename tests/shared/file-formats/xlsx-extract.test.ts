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
});
