import {
  buildOcrTextAndWords,
  OCR_LANGUAGES,
  ocrImageBytes,
  type OcrRecognizeData,
  type OcrWorkerLoader,
} from '../../src/offscreen/ocr-engine';
import { MAX_IMAGE_GUARD_BYTES } from '../../src/shared/file-formats/encoding';
import {
  alignSpansToOcrWords,
  boxesForSpans,
  imageFallbackReasonText,
  prepareImageFromBytes,
  redactPreparedImage,
  sanitizePreparedFile,
} from '../../src/shared/file-review/file-pipeline';

const { stripTesseractRemoteDefaults } = require('../../scripts/strip-tesseract-remote-defaults-loader');

function makeLoader(
  data: OcrRecognizeData,
  options: { createError?: Error; recognizeError?: Error } = {},
) {
  let terminated = false;
  let capturedLangs = '';
  let capturedOem = -1;
  let capturedOptions: Record<string, unknown> = {};

  const loader: OcrWorkerLoader = {
    createWorker: async (langs, oem, opts) => {
      capturedLangs = langs;
      capturedOem = oem;
      capturedOptions = opts;
      if (options.createError) throw options.createError;
      return {
        recognize: async () => {
          if (options.recognizeError) throw options.recognizeError;
          return { data };
        },
        terminate: async () => {
          terminated = true;
        },
      };
    },
  };

  return {
    loader,
    terminated: () => terminated,
    captured: () => ({ langs: capturedLangs, oem: capturedOem, options: capturedOptions }),
  };
}

describe('ocr-engine (Phase 4a)', () => {
  test('buildOcrTextAndWords produces exact UTF-16 offsets across lines and skips invalid boxes', () => {
    const { text, words } = buildOcrTextAndWords({
      lines: [
        {
          words: [
            { text: 'Name:', bbox: { x0: 10, y0: 10, x1: 50, y1: 24 } },
            { text: 'Zoë', bbox: { x0: 55, y0: 10, x1: 80, y1: 24 } },
            { text: 'Müller', bbox: { x0: 85, y0: 10, x1: 130, y1: 24 } },
          ],
        },
        {
          words: [
            { text: 'jane@example.de', bbox: { x0: 10, y0: 30, x1: 140, y1: 44 } },
            { text: 'badbox', bbox: { x0: 10, y0: 30, x1: 10, y1: 44 } },
          ],
        },
      ],
    });

    expect(text).toBe('Name: Zoë Müller\njane@example.de badbox');
    expect(words).toHaveLength(4);
    for (const w of words) {
      expect(text.slice(w.start, w.end)).toBe(w.text);
    }
  });

  test('ocrImageBytes configures offline EU 24-language worker and always terminates it', async () => {
    const mock = makeLoader({
      lines: [{ words: [{ text: 'Hello', bbox: { x0: 0, y0: 0, x1: 40, y1: 15 } }] }],
    });

    const result = await ocrImageBytes(Uint8Array.from([137, 80, 78, 71]), 'image/png', mock.loader);

    expect(result.ok).toBe(true);
    expect(mock.terminated()).toBe(true);
    expect(mock.captured().langs).toBe(OCR_LANGUAGES);
    expect(OCR_LANGUAGES).toBe('Latin+ell+bul');
    expect(mock.captured().oem).toBe(1);
    expect(mock.captured().options).toMatchObject({
      workerBlobURL: false,
      cacheMethod: 'none',
      gzip: true,
    });
    expect(String(mock.captured().options.workerPath)).toContain('vendor/tesseract/worker.min.js');
    expect(String(mock.captured().options.corePath)).toContain('vendor/tesseract/tesseract-core-simd-lstm.wasm.js');
    expect(String(mock.captured().options.langPath)).toContain('models/ocr');
  });

  test('ocrImageBytes handles empty, oversized, unavailable, and invalid images cleanly', async () => {
    const mock = makeLoader({ lines: [] });
    expect(await ocrImageBytes(new Uint8Array(0), 'image/png', mock.loader)).toEqual({
      ok: false,
      reason: 'invalid-image',
    });
    expect(await ocrImageBytes(new Uint8Array(MAX_IMAGE_GUARD_BYTES + 1), 'image/png', mock.loader)).toEqual({
      ok: false,
      reason: 'oversized',
    });
    expect(await ocrImageBytes(Uint8Array.from([1, 2, 3]), 'image/png', mock.loader)).toEqual({
      ok: false,
      reason: 'empty-image',
    });
    expect(mock.terminated()).toBe(true);

    const unavailable = makeLoader({}, { createError: new Error('missing traineddata') });
    expect(await ocrImageBytes(Uint8Array.from([1, 2, 3]), 'image/png', unavailable.loader)).toEqual({
      ok: false,
      reason: 'ocr-unavailable',
    });

    // If Tesseract.js fires errorHandler while createWorker stays pending, we still settle cleanly.
    const hangingLoader: OcrWorkerLoader = {
      createWorker: (_langs, _oem, opts) =>
        new Promise(() => {
          const handler = opts.errorHandler as ((err: unknown) => void) | undefined;
          setTimeout(() => handler?.(new Error('404 traineddata')), 5);
        }),
    };
    expect(await ocrImageBytes(Uint8Array.from([1, 2, 3]), 'image/png', hangingLoader)).toEqual({
      ok: false,
      reason: 'ocr-unavailable',
    });
  });

  test('boxesForSpans and prepareImageFromBytes map approved spans to pixel boxes and fall back on empty OCR', async () => {
    const words = [
      { text: 'Call', start: 0, end: 4, bbox: { x0: 10, y0: 10, x1: 40, y1: 24 } },
      { text: 'Jane', start: 5, end: 9, bbox: { x0: 45, y0: 10, x1: 80, y1: 24 } },
      { text: 'Doe', start: 10, end: 13, bbox: { x0: 85, y0: 10, x1: 115, y1: 24 } },
    ];
    const spans = [
      {
        segmentIndex: 0,
        startChar: 5,
        endChar: 13,
        text: 'Jane Doe',
        entity_type: 'PERSON' as const,
        score: 0.95,
        source: 'ner' as const,
        role: 'value' as const,
        selectedByDefault: true,
      },
      {
        segmentIndex: 1, // filename segment -> ignored for pixel boxes
        startChar: 0,
        endChar: 4,
        text: 'shot',
        entity_type: 'PERSON' as const,
        score: 0.95,
        source: 'ner' as const,
        role: 'filename' as const,
        selectedByDefault: true,
      },
    ];

    expect(boxesForSpans(words, spans, 1)).toEqual([words[1].bbox, words[2].bbox]);

    const file = { name: 'receipt.jpg', type: 'image/jpeg', size: 10, lastModified: 1234 };
    const ready = await prepareImageFromBytes(file, Uint8Array.from([0xff, 0xd8]), 'image/jpeg', async () => ({
      ok: true,
      text: 'Call Jane Doe',
      words,
    }));
    expect(ready.kind).toBe('ready');
    if (ready.kind === 'ready') {
      expect(ready.file.name).toBe('receipt.png');
      expect(ready.file.mimeType).toBe('image/png');
      expect(ready.file.imageOcr?.words).toEqual(words);

      let capturedBoxes: unknown[] = [];
      const sanitized = sanitizePreparedFile(ready.file, spans, { defaultMode: 'placeholder' });
      expect(sanitized.ok && sanitized.filename).toBe('[PERSON_1]ipt.png');
      const redacted = await redactPreparedImage(
        ready.file,
        spans,
        async (_bytes, _mime, boxes) => {
          capturedBoxes = [...boxes];
          return { ok: true, bytes: Uint8Array.from([137, 80, 78, 71]), mimeType: 'image/png' };
        },
        sanitized.ok ? sanitized.filename : undefined,
      );
      expect(redacted.ok).toBe(true);
      if (redacted.ok) expect(redacted.filename).toBe('[PERSON_1]ipt.png');
      expect(capturedBoxes).toEqual([words[1].bbox, words[2].bbox]);
    }

    const fallback = await prepareImageFromBytes(file, Uint8Array.from([0xff, 0xd8]), 'image/jpeg', async () => ({
      ok: false,
      reason: 'empty-image',
    }));
    expect(fallback).toEqual({ kind: 'image', reason: 'empty-image' });
    expect(imageFallbackReasonText('oversized')).toContain('5 MB');
    expect(imageFallbackReasonText('ocr-unavailable')).toContain('OCR models');
    expect(imageFallbackReasonText('empty-image')).toContain('no readable text');
  });

  test('alignSpansToOcrWords snaps partial body spans to full OCR word boundaries', async () => {
    const words = [
      { text: 'Email:', start: 0, end: 6, bbox: { x0: 0, y0: 0, x1: 40, y1: 14 } },
      { text: 'Iluákas.weber@example.de', start: 7, end: 31, bbox: { x0: 45, y0: 0, x1: 210, y1: 14 } },
    ];
    const file = { name: 'receipt.png', type: 'image/png', size: 10, lastModified: 1234 };
    const ready = await prepareImageFromBytes(file, Uint8Array.from([137, 80, 78, 71]), 'image/png', async () => ({
      ok: true,
      text: 'Email: Iluákas.weber@example.de',
      words,
    }));
    expect(ready.kind).toBe('ready');
    if (ready.kind !== 'ready') return;

    const aligned = alignSpansToOcrWords(ready.file, [
      {
        segmentIndex: 0,
        startChar: 14,
        endChar: 31,
        text: '.weber@example.de',
        entity_type: 'EMAIL',
        score: 0.99,
        source: 'regex',
        role: 'value',
        selectedByDefault: true,
      },
      {
        segmentIndex: 1,
        startChar: 0,
        endChar: 4,
        text: 'rece',
        entity_type: 'PERSON',
        score: 0.8,
        source: 'ner',
        role: 'filename',
        selectedByDefault: true,
      },
    ]);

    expect(aligned[0]).toMatchObject({
      segmentIndex: 0,
      startChar: 7,
      endChar: 31,
      text: 'Iluákas.weber@example.de',
      entity_type: 'EMAIL',
    });
    expect(aligned[1]).toMatchObject({
      segmentIndex: 1,
      startChar: 0,
      endChar: 4,
      text: 'rece',
    });
  });

  test('stripTesseractRemoteDefaults removes jsDelivr CDN URLs', () => {
    const sample =
      'workerPath:"https://cdn.jsdelivr.net/npm/tesseract.js@v5.1.1/dist/worker.min.js",core:"https://cdn.jsdelivr.net/npm/tesseract.js-core@v5"';
    const stripped = stripTesseractRemoteDefaults(sample);
    expect(stripped).not.toContain('cdn.jsdelivr.net');
  });
});
