import { extractDocx } from '../../../src/shared/file-formats/docx-extract';
import { packageBytes, wordDocument, wordPart } from './office-fixtures';

const run = (text: string): string => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
const p = (inner: string, style?: string): string =>
  `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}${inner}</w:p>`;

async function md(parts: Record<string, string>): Promise<string> {
  const result = await extractDocx(packageBytes(parts));
  if (!result.ok) throw new Error(result.reason);
  expect(result).toMatchObject({ format: 'md', extension: '.md', mimeType: 'text/markdown' });
  return result.text;
}

describe('extractDocx', () => {
  test('joins split runs without a seam, keeps paragraphs apart, and decodes entities', async () => {
    const text = await md({
      'word/document.xml': wordDocument(
        p(`${run('Call ')}${run('Jane')}${run(' Doe')}${run(' &amp; Zo&#235; today.')}`) +
          p(`${run('Line one')}<w:r><w:br/></w:r>${run('line two')}<w:r><w:tab/></w:r>${run('tabbed')}`) +
          p(''),
      ),
    });

    expect(text).toBe('Call Jane Doe & Zoë today.\n\nLine one\nline two\ttabbed\n');
  });

  test('headings become Markdown headings', async () => {
    const text = await md({
      'word/document.xml': wordDocument(p(run('Title'), 'Heading1') + p(run('Sub'), 'heading3') + p(run('Body'), 'Normal')),
    });

    expect(text).toBe('# Title\n\n### Sub\n\nBody\n');
  });

  test('tables become pipe tables, with cell text flattened and bars escaped', async () => {
    const cell = (inner: string): string => `<w:tc>${inner}</w:tc>`;
    const text = await md({
      'word/document.xml': wordDocument(
        '<w:tbl>' +
          `<w:tr>${cell(p(run('Name')))}${cell(p(run('Note')))}</w:tr>` +
          `<w:tr>${cell(p(run('Jane Doe')))}${cell(p(run('a|b')) + p(`${run('two')}<w:r><w:br/></w:r>${run('lines')}`))}</w:tr>` +
          '</w:tbl>' +
          p(run('After.')),
      ),
    });

    expect(text).toBe('| Name | Note |\n| --- | --- |\n| Jane Doe | a\\|b two lines |\n\nAfter.\n');
  });

  test('headers, body, notes, comments with their authors, and footers, in that order', async () => {
    const text = await md({
      'word/document.xml': wordDocument(p(run('Body'))),
      'word/footer1.xml': wordPart('w:ftr', p(run('Footer'))),
      'word/header2.xml': wordPart('w:hdr', p(run('Header two'))),
      'word/header1.xml': wordPart('w:hdr', p(run('Header one'))),
      'word/footnotes.xml': wordPart(
        'w:footnotes',
        `<w:footnote w:type="separator" w:id="-1">${p(run('---'))}</w:footnote>` +
          `<w:footnote w:type="continuationSeparator" w:id="0">${p(run('---'))}</w:footnote>` +
          `<w:footnote w:id="1">${p(run('Footnote'))}</w:footnote>`,
      ),
      'word/endnotes.xml': wordPart('w:endnotes', `<w:endnote w:id="1">${p(run('Endnote'))}</w:endnote>`),
      'word/comments.xml': wordPart(
        'w:comments',
        `<w:comment w:id="0" w:author="Jane Doe">${p(run('Check this.'))}${p(run('Second paragraph.'))}</w:comment>` +
          `<w:comment w:id="1">${p(run('Anonymous.'))}</w:comment>`,
      ),
    });

    expect(text).toBe(
      [
        'Header one',
        'Header two',
        'Body',
        'Footnote',
        'Endnote',
        'Comment (Jane Doe): Check this.',
        'Second paragraph.',
        'Comment: Anonymous.',
        'Footer',
      ].join('\n\n') + '\n',
    );
  });

  test('deleted text, field instructions and the fallback copy of alternate content are left out', async () => {
    const text = await md({
      'word/document.xml': wordDocument(
        p(
          `${run('Kept ')}<w:del><w:r><w:delText>deleted</w:delText></w:r>${run('also deleted')}</w:del>` +
            `<w:r><w:instrText> HYPERLINK "mailto:secret@example.com" </w:instrText></w:r>${run('end.')}`,
        ) +
          p(
            '<mc:AlternateContent><mc:Choice Requires="wps">' +
              run('Text box once') +
              '</mc:Choice><mc:Fallback>' +
              run('Text box once') +
              '</mc:Fallback></mc:AlternateContent>',
          ),
      ),
    });

    expect(text).toBe('Kept end.\n\nText box once\n');
  });

  test('hidden runs (<w:vanish/> and <w:specVanish/>) are left out, while 0/false/off stay visible', async () => {
    const text = await md({
      'word/document.xml': wordDocument(
        p(
          `${run('Visible ')}` +
            `<w:r><w:rPr><w:vanish/></w:rPr><w:t>secret1</w:t></w:r>` +
            `<w:r><w:rPr><w:vanish w:val="true"/></w:rPr><w:t>secret2</w:t></w:r>` +
            `<w:r><w:rPr><w:specVanish/></w:rPr><w:t>secret3</w:t></w:r>` +
            `<w:r><w:rPr><w:vanish w:val="0"/></w:rPr><w:t>kept1 </w:t></w:r>` +
            `<w:r><w:rPr><w:vanish w:val="off"/></w:rPr><w:t>kept2 </w:t></w:r>` +
            `<w:r><w:rPr><w:specVanish w:val="OFF"/></w:rPr><w:t>kept3</w:t></w:r>`,
        ),
      ),
    });

    expect(text).toBe('Visible kept1 kept2 kept3\n');
  });

  test('refuses macros, signatures, a package without a document, and one with nothing in it', async () => {
    const body = wordDocument(p(run('x')));

    expect(await extractDocx(packageBytes({ 'word/document.xml': body, 'word/vbaProject.bin': 'macro' }))).toEqual({
      ok: false,
      reason: 'invalid-office',
    });
    expect(await extractDocx(packageBytes({ 'word/document.xml': body, '_xmlsignatures/sig1.xml': '<x/>' }))).toEqual({
      ok: false,
      reason: 'invalid-office',
    });
    expect(await extractDocx(packageBytes({ 'xl/workbook.xml': '<x/>' }))).toEqual({ ok: false, reason: 'invalid-office' });
    expect(await extractDocx(packageBytes({ 'word/document.xml': wordDocument(p('')) }))).toEqual({
      ok: false,
      reason: 'empty-office',
    });
  });

  test('maps what the ZIP reader refuses to the Office reasons', async () => {
    const ole = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);

    expect(await extractDocx(ole)).toEqual({ ok: false, reason: 'encrypted' });
    expect(await extractDocx(new TextEncoder().encode('not a zip'))).toEqual({ ok: false, reason: 'invalid-office' });
  });
});
