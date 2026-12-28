import { extractPdfText, hasPdfHeader, MAX_PDF_PAGES, type PdfDocumentLoader } from '../../src/offscreen/pdf-extract';
import { MAX_FILE_GUARD_BYTES, MAX_PDF_GUARD_BYTES } from '../../src/shared/file-formats/encoding';

const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF\n');

interface FakePageSpec {
  items?: Array<{ str: string; hasEOL?: boolean; width?: number; height?: number; transform?: number[] }>;
  annotations?: Array<Record<string, unknown>>;
}

function makeLoader(
  pages: FakePageSpec[],
  options: {
    numPages?: number;
    fieldObjects?: Record<string, Array<{ value?: unknown }>> | null;
    loadError?: unknown;
  } = {},
): { loader: PdfDocumentLoader; destroyed: () => boolean; cleanedPages: () => number; lastParams: () => Record<string, unknown> | undefined } {
  let isDestroyed = false;
  let cleaned = 0;
  let capturedParams: Record<string, unknown> | undefined;

  const loader: PdfDocumentLoader = {
    getDocument: ((params: Record<string, unknown>) => {
      capturedParams = params;
      if (options.loadError) {
        return {
          promise: Promise.reject(options.loadError),
          destroy: async () => {
            isDestroyed = true;
          },
        };
      }
      const pdfDoc = {
        numPages: options.numPages ?? pages.length,
        getPage: async (pageNumber: number) => {
          const spec = pages[pageNumber - 1] ?? {};
          return {
            getTextContent: async () => ({ items: spec.items ?? [] }),
            getAnnotations: async () => spec.annotations ?? [],
            cleanup: () => {
              cleaned += 1;
            },
          };
        },
        getFieldObjects: async () => options.fieldObjects ?? null,
        destroy: async () => {
          isDestroyed = true;
        },
      };
      return {
        promise: Promise.resolve(pdfDoc),
        destroy: async () => {
          isDestroyed = true;
        },
      };
    }) as unknown as PdfDocumentLoader['getDocument'],
  };

  return {
    loader,
    destroyed: () => isDestroyed,
    cleanedPages: () => cleaned,
    lastParams: () => capturedParams,
  };
}

describe('extractPdfText', () => {
  test('detects %PDF- header within the first 1024 bytes', () => {
    expect(hasPdfHeader(PDF_BYTES)).toBe(true);
    const prefixed = new Uint8Array(200);
    prefixed.set(PDF_BYTES.subarray(0, 5), 100);
    expect(hasPdfHeader(prefixed)).toBe(true);
    expect(hasPdfHeader(new TextEncoder().encode('not a pdf'))).toBe(false);
  });

  test('refuses empty, non-PDF, and oversized byte buffers before loading PDF.js', async () => {
    const mock = makeLoader([]);
    expect(await extractPdfText(new Uint8Array(0), mock.loader)).toEqual({ ok: false, reason: 'invalid-pdf' });
    expect(await extractPdfText(new TextEncoder().encode('hello'), mock.loader)).toEqual({
      ok: false,
      reason: 'invalid-pdf',
    });
    expect(await extractPdfText(new Uint8Array(MAX_PDF_GUARD_BYTES + 1), mock.loader)).toEqual({
      ok: false,
      reason: 'oversized',
    });
    expect(mock.lastParams()).toBeUndefined();
  });

  test('extracts a single-page PDF with line and paragraph breaks and locks down PDF.js options', async () => {
    const mock = makeLoader([
      {
        items: [
          { str: 'Dear', height: 12, transform: [1, 0, 0, 1, 50, 700] },
          { str: 'Jane Doe,', height: 12, transform: [1, 0, 0, 1, 80, 700], hasEOL: true },
          { str: 'Email: jane@example.com', height: 12, transform: [1, 0, 0, 1, 50, 686] },
          { str: 'Second paragraph.', height: 12, transform: [1, 0, 0, 1, 50, 650] },
        ],
      },
    ]);

    const result = await extractPdfText(PDF_BYTES, mock.loader);

    expect(result).toEqual({
      ok: true,
      format: 'md',
      extension: '.md',
      mimeType: 'text/markdown',
      text: 'Dear Jane Doe,\nEmail: jane@example.com\n\nSecond paragraph.\n',
    });
    expect(mock.destroyed()).toBe(true);
    expect(mock.cleanedPages()).toBe(1);
    expect(mock.lastParams()).toMatchObject({
      cMapPacked: true,
      isEvalSupported: false,
      useWorkerFetch: false,
      disableAutoFetch: true,
      disableFontFace: true,
      useSystemFonts: false,
    });
    expect(String(mock.lastParams()?.cMapUrl)).toContain('vendor/pdfjs/cmaps/');
  });

  test('joins adjacent font-split runs without inserting a space inside emails', async () => {
    const mock = makeLoader([
      {
        items: [
          { str: 'Contact', width: 42, height: 12, transform: [1, 0, 0, 1, 50, 700] },
          { str: 'jane@', width: 30, height: 12, transform: [1, 0, 0, 1, 96, 700] },
          // Adjacent font change at x = 96 + 30 = 126 (gap = 0): must NOT insert a space.
          { str: 'example.com', width: 65, height: 12, transform: [1, 0, 0, 1, 126, 700] },
        ],
      },
    ]);

    const result = await extractPdfText(PDF_BYTES, mock.loader);

    expect(result.ok && result.text).toBe('Contact jane@example.com\n');
  });

  test('extracts multi-page PDFs with page headings, annotation notes, and AcroForm field values', async () => {
    const mock = makeLoader(
      [
        {
          items: [{ str: 'Page one body.', height: 12, transform: [1, 0, 0, 1, 50, 700] }],
          annotations: [
            { contentsObj: { str: 'Check SSN 123-45-6789' }, titleObj: { str: 'Reviewer' } },
            { fieldName: 'Applicant', fieldValue: 'Ada Lovelace' },
            { fieldName: 'Agreed', fieldValue: 'Off' },
          ],
        },
        {
          items: [{ str: 'Page two body.', height: 12, transform: [1, 0, 0, 1, 50, 700] }],
        },
      ],
      {
        fieldObjects: {
          Applicant: [{ value: 'Ada Lovelace' }], // already seen on page 1 -> deduplicated
          HiddenField: [{ value: 'DE89370400440532013000' }],
        },
      },
    );

    const result = await extractPdfText(PDF_BYTES, mock.loader);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.text).toContain('## Page 1\n\nPage one body.');
      expect(result.text).toContain('[Note (Reviewer)] Check SSN 123-45-6789');
      expect(result.text).toContain('[Field: Applicant] Ada Lovelace');
      expect(result.text).not.toContain('[Field: Agreed]');
      expect(result.text).toContain('## Page 2\n\nPage two body.');
      expect(result.text).toContain('## Form fields\n\n[Field: HiddenField] DE89370400440532013000');
    }
    expect(mock.cleanedPages()).toBe(2);
    expect(mock.destroyed()).toBe(true);
  });

  test('refuses scanned/image-only PDFs with empty-pdf even when notes or form fields exist', async () => {
    const emptyMock = makeLoader([{ items: [{ str: '   ' }] }, { items: [] }]);
    expect(await extractPdfText(PDF_BYTES, emptyMock.loader)).toEqual({ ok: false, reason: 'empty-pdf' });
    expect(emptyMock.destroyed()).toBe(true);

    const annotatedScan = makeLoader(
      [{ items: [], annotations: [{ contentsObj: { str: 'Reviewer note' } }] }],
      { fieldObjects: { Name: [{ value: 'Jane Doe' }] } },
    );
    expect(await extractPdfText(PDF_BYTES, annotatedScan.loader)).toEqual({ ok: false, reason: 'empty-pdf' });
    expect(annotatedScan.destroyed()).toBe(true);
  });

  test('maps PasswordException to encrypted and other load failures to invalid-pdf', async () => {
    const pwErr = Object.assign(new Error('No password given'), { name: 'PasswordException', code: 1 });
    const encMock = makeLoader([], { loadError: pwErr });
    expect(await extractPdfText(PDF_BYTES, encMock.loader)).toEqual({ ok: false, reason: 'encrypted' });
    expect(encMock.destroyed()).toBe(true);

    const badMock = makeLoader([], { loadError: new Error('Invalid PDF structure') });
    expect(await extractPdfText(PDF_BYTES, badMock.loader)).toEqual({ ok: false, reason: 'invalid-pdf' });
  });

  test('enforces MAX_PDF_PAGES and MAX_FILE_GUARD_BYTES output cap', async () => {
    const tooManyPages = makeLoader([], { numPages: MAX_PDF_PAGES + 1 });
    expect(await extractPdfText(PDF_BYTES, tooManyPages.loader)).toEqual({ ok: false, reason: 'oversized' });
    expect(tooManyPages.destroyed()).toBe(true);

    const hugeText = makeLoader([
      { items: [{ str: 'A'.repeat(MAX_FILE_GUARD_BYTES + 10) }] },
    ]);
    expect(await extractPdfText(PDF_BYTES, hugeText.loader)).toEqual({ ok: false, reason: 'oversized' });
    expect(hugeText.destroyed()).toBe(true);
  });
});
