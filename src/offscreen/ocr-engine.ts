/**
 * Privacy Guardrail — local offline OCR and canvas pixel-redaction (Phase 4a)
 *
 * Runs inside the extension's offscreen document using a locally bundled
 * Tesseract.js worker + WASM core + `tessdata_fast` EU models (`Latin`, `ell`,
 * `bul`) covering all 24 official EU languages with zero network access.
 * Terminates the worker immediately after each run so idle RAM stays at 0 MB.
 */

import { createWorker } from 'tesseract.js';
import { MAX_FILE_GUARD_BYTES, MAX_IMAGE_GUARD_BYTES } from '../shared/file-formats/encoding';

/** Covers all 24 EU languages: 22 Latin-script + Greek (`ell`) + Bulgarian (`bul`). */
export const OCR_LANGUAGES = 'Latin+ell+bul';
const OCR_STARTUP_TIMEOUT_MS = 15_000;

export interface OcrBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface OcrWord {
  text: string;
  /** Exact UTF-16 start offset of this word inside the returned OCR `text`. */
  start: number;
  /** Exact UTF-16 end offset (exclusive) of this word inside the returned OCR `text`. */
  end: number;
  bbox: OcrBox;
}

export type OcrFailureReason = 'empty-image' | 'invalid-image' | 'oversized' | 'ocr-unavailable';

export type OcrImageResult =
  | {
      ok: true;
      text: string;
      words: OcrWord[];
    }
  | { ok: false; reason: OcrFailureReason };

export type RedactImageResult =
  | { ok: true; bytes: Uint8Array; mimeType: 'image/png' }
  | { ok: false; reason: 'invalid-image' };

export interface OcrRawWord {
  text?: string;
  bbox?: OcrBox;
}

export interface OcrRawLine {
  words?: readonly OcrRawWord[];
}

export interface OcrRecognizeData {
  text?: string;
  lines?: readonly OcrRawLine[];
  words?: readonly OcrRawWord[];
}

export interface OcrWorkerLike {
  recognize(image: unknown): Promise<{ data: OcrRecognizeData }>;
  terminate(): Promise<unknown>;
}

export interface OcrWorkerLoader {
  createWorker: (
    langs: string,
    oem: number,
    options: Record<string, unknown>,
  ) => Promise<OcrWorkerLike>;
}

const DEFAULT_LOADER: OcrWorkerLoader = {
  createWorker: (langs, oem, options) =>
    createWorker(langs, oem, options as Parameters<typeof createWorker>[2]) as unknown as Promise<OcrWorkerLike>,
};

function validBox(bbox: OcrBox | undefined): bbox is OcrBox {
  return (
    !!bbox &&
    typeof bbox.x0 === 'number' &&
    typeof bbox.y0 === 'number' &&
    typeof bbox.x1 === 'number' &&
    typeof bbox.y1 === 'number' &&
    bbox.x1 > bbox.x0 &&
    bbox.y1 > bbox.y0
  );
}

/**
 * Reconstruct clean line-structured text together with exact `[start, end)`
 * character offsets for every OCR word and its pixel bounding box.
 */
export function buildOcrTextAndWords(data: OcrRecognizeData): { text: string; words: OcrWord[] } {
  const words: OcrWord[] = [];
  const lineStrings: string[] = [];
  let offset = 0;

  const rawLines: ReadonlyArray<readonly OcrRawWord[]> =
    Array.isArray(data.lines) && data.lines.length > 0
      ? data.lines.map((line) => line.words ?? [])
      : Array.isArray(data.words) && data.words.length > 0
        ? [data.words]
        : [];

  for (const lineWords of rawLines) {
    const pieces: string[] = [];
    for (const raw of lineWords) {
      const token = typeof raw.text === 'string' ? raw.text.trim() : '';
      if (!token) continue;
      if (pieces.length > 0) {
        pieces.push(' ');
        offset += 1;
      } else if (lineStrings.length > 0) {
        offset += 1; // '\n' separator between lines
      }
      const start = offset;
      pieces.push(token);
      offset += token.length;
      if (validBox(raw.bbox)) {
        words.push({ text: token, start, end: offset, bbox: { ...raw.bbox } });
      }
    }
    if (pieces.length > 0) {
      lineStrings.push(pieces.join(''));
    }
  }

  return { text: lineStrings.join('\n'), words };
}

function localTesseractOptions(): Record<string, unknown> {
  const getUrl =
    typeof chrome !== 'undefined' && typeof chrome.runtime?.getURL === 'function'
      ? (p: string) => chrome.runtime.getURL(p)
      : (p: string) => p;
  return {
    workerPath: getUrl('vendor/tesseract/worker.min.js'),
    corePath: getUrl('vendor/tesseract/tesseract-core-simd-lstm.wasm.js'),
    langPath: getUrl('models/ocr'),
    workerBlobURL: false,
    cacheMethod: 'none',
    gzip: true,
  };
}

export interface OcrSession {
  recognize(source: Blob | HTMLCanvasElement): Promise<OcrImageResult>;
  terminate(): Promise<void>;
}

/**
 * Start a reusable local offline OCR worker session (used by multi-page
 * scanned PDFs so the ~40 MiB traineddata loads once per document). Always
 * call `terminate()` in a `finally` block so idle RAM returns to 0 MB.
 */
export async function createOcrSession(
  loader: OcrWorkerLoader = DEFAULT_LOADER,
): Promise<{ ok: true; session: OcrSession } | { ok: false; reason: 'ocr-unavailable' }> {
  let worker: OcrWorkerLike | null = null;
  let startupSettled = false;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    // In Tesseract.js 5.x, a missing traineddata or worker error can fire
    // `errorHandler` while leaving `createWorker()` pending. Race against both
    // `errorHandler` and a startup timeout so uploads never stall.
    let rejectStartup: (err: unknown) => void = () => undefined;
    const startupFailure = new Promise<never>((_resolve, reject) => {
      rejectStartup = reject;
    });
    const startupTimeout = new Promise<never>((_resolve, reject) => {
      startupTimer = setTimeout(() => reject(new Error('OCR startup timed out')), OCR_STARTUP_TIMEOUT_MS);
    });

    const createPromise = loader.createWorker(OCR_LANGUAGES, 1, {
      ...localTesseractOptions(),
      errorHandler: (err: unknown) => {
        if (!startupSettled) rejectStartup(err);
      },
    });
    // Prevent unhandled rejection if `createPromise` resolves/rejects after timeout or errorHandler.
    createPromise.then(
      (lateWorker) => {
        if (startupSettled && lateWorker !== worker) {
          void lateWorker.terminate().catch(() => undefined);
        }
      },
      () => undefined,
    );

    // OEM 1 = LSTM_ONLY (matches `tesseract-core-simd-lstm.wasm.js` + `tessdata_fast`).
    worker = await Promise.race([createPromise, startupFailure, startupTimeout]);
    startupSettled = true;
  } catch {
    startupSettled = true;
    return { ok: false, reason: 'ocr-unavailable' };
  } finally {
    if (startupTimer !== undefined) clearTimeout(startupTimer);
  }

  const activeWorker = worker;
  return {
    ok: true,
    session: {
      async recognize(source: Blob | HTMLCanvasElement): Promise<OcrImageResult> {
        try {
          const { data } = await activeWorker.recognize(source);
          const { text, words } = buildOcrTextAndWords(data);
          if (text.trim() === '' || words.length === 0) {
            return { ok: false, reason: 'empty-image' };
          }
          if (new TextEncoder().encode(text).length > MAX_FILE_GUARD_BYTES) {
            return { ok: false, reason: 'oversized' };
          }
          return { ok: true, text, words };
        } catch {
          return { ok: false, reason: 'invalid-image' };
        }
      },
      async terminate(): Promise<void> {
        try {
          await activeWorker.terminate();
        } catch {
          // Ignore cleanup failures.
        }
      },
    },
  };
}

/** Run local offline OCR on an image Blob or HTMLCanvasElement. */
export async function ocrImageSource(
  source: Blob | HTMLCanvasElement,
  loader: OcrWorkerLoader = DEFAULT_LOADER,
): Promise<OcrImageResult> {
  const started = await createOcrSession(loader);
  if (!started.ok) return started;
  try {
    return await started.session.recognize(source);
  } finally {
    await started.session.terminate();
  }
}

/** Run local offline OCR on raw image bytes (capped at `MAX_IMAGE_GUARD_BYTES`). */
export async function ocrImageBytes(
  bytes: Uint8Array,
  mimeType: string,
  loader: OcrWorkerLoader = DEFAULT_LOADER,
): Promise<OcrImageResult> {
  if (bytes.length === 0) return { ok: false, reason: 'invalid-image' };
  if (bytes.length > MAX_IMAGE_GUARD_BYTES) return { ok: false, reason: 'oversized' };
  const blob = new Blob([bytes as BlobPart], { type: mimeType || 'image/png' });

  // Normalize EXIF orientation onto a canvas via `createImageBitmap` so rotated
  // JPEGs OCR upright AND word bounding boxes match `redactImageBytes` 1-to-1.
  if (typeof createImageBitmap === 'function' && typeof document !== 'undefined') {
    let bitmap: ImageBitmap | null = null;
    const canvas = document.createElement('canvas');
    try {
      bitmap = await createImageBitmap(blob);
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return { ok: false, reason: 'invalid-image' };
      ctx.drawImage(bitmap, 0, 0);
      return await ocrImageSource(canvas, loader);
    } catch {
      return { ok: false, reason: 'invalid-image' };
    } finally {
      canvas.width = 0;
      canvas.height = 0;
      bitmap?.close();
    }
  }

  return ocrImageSource(blob, loader);
}

const REDACT_PAD_PX = 2;

/**
 * Render the image onto a fresh canvas (stripping EXIF metadata), paint solid
 * dark redaction boxes over `boxes`, and re-encode as PNG.
 */
export async function redactImageBytes(
  bytes: Uint8Array,
  mimeType: string,
  boxes: readonly OcrBox[],
): Promise<RedactImageResult> {
  if (bytes.length === 0 || typeof createImageBitmap !== 'function' || typeof document === 'undefined') {
    return { ok: false, reason: 'invalid-image' };
  }
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: mimeType || 'image/png' }));
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return { ok: false, reason: 'invalid-image' };

    ctx.drawImage(bitmap, 0, 0);
    ctx.fillStyle = '#111827';
    for (const box of boxes) {
      const x = Math.max(0, Math.floor(box.x0) - REDACT_PAD_PX);
      const y = Math.max(0, Math.floor(box.y0) - REDACT_PAD_PX);
      const w = Math.min(canvas.width - x, Math.ceil(box.x1 - box.x0) + REDACT_PAD_PX * 2);
      const h = Math.min(canvas.height - y, Math.ceil(box.y1 - box.y0) + REDACT_PAD_PX * 2);
      if (w > 0 && h > 0) ctx.fillRect(x, y, w, h);
    }

    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    canvas.width = 0;
    canvas.height = 0;
    if (!blob) return { ok: false, reason: 'invalid-image' };
    const outBytes = new Uint8Array(await blob.arrayBuffer());
    return { ok: true, bytes: outBytes, mimeType: 'image/png' };
  } catch {
    return { ok: false, reason: 'invalid-image' };
  } finally {
    bitmap?.close();
  }
}
