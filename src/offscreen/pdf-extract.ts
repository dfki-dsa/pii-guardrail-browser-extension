/**
 * Privacy Guardrail — `.pdf` to Markdown text export
 *
 * Phase 3a of ADR-0003. Runs inside the extension's offscreen document using
 * a locally bundled PDF.js worker (`isEvalSupported: false`, zero network).
 * Extracts page text, annotation notes, and AcroForm field values into `.md`.
 * Encrypted PDFs, malformed files, and image-only scans (no text layer) are
 * refused rather than treated as clean.
 */

import * as pdfjsLib from 'pdfjs-dist';
import { MAX_FILE_GUARD_BYTES, MAX_PDF_GUARD_BYTES } from '../shared/file-formats/encoding';
import { createOcrSession, type OcrImageResult, type OcrSession } from './ocr-engine';

/** Hard page cap so a huge PDF cannot stall the offscreen worker. */
export const MAX_PDF_PAGES = 200;
/** Max pages OCR'd on a scanned (image-only) PDF to keep latency bounded. */
export const MAX_OCR_PDF_PAGES = 10;

export type PdfExtractFailureReason = 'encrypted' | 'invalid-pdf' | 'empty-pdf' | 'oversized';

export type PdfExtractResult =
  | {
      ok: true;
      format: 'md';
      extension: '.md';
      mimeType: 'text/markdown';
      text: string;
    }
  | { ok: false; reason: PdfExtractFailureReason };

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

let workerConfigured = false;

function configureLocalWorker(): void {
  if (workerConfigured) return;
  workerConfigured = true;
  if (typeof chrome !== 'undefined' && typeof chrome.runtime?.getURL === 'function') {
    pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('vendor/pdfjs/pdf.worker.min.mjs');
  }
}

/** PDF 1.7 allows up to 1024 leading bytes before `%PDF-`. */
export function hasPdfHeader(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 1024);
  outer: for (let i = 0; i <= limit - PDF_MAGIC.length; i++) {
    for (let j = 0; j < PDF_MAGIC.length; j++) {
      if (bytes[i + j] !== PDF_MAGIC[j]) continue outer;
    }
    return true;
  }
  return false;
}

interface TextItemLike {
  str?: string;
  hasEOL?: boolean;
  width?: number;
  height?: number;
  transform?: number[];
}

interface AnnotationLike {
  subtype?: string;
  contents?: string;
  contentsObj?: { str?: string };
  title?: string;
  titleObj?: { str?: string };
  fieldName?: string;
  fieldValue?: unknown;
}

/** Reconstruct readable lines and paragraphs from a page's PDF.js text items. */
function formatPageText(items: readonly TextItemLike[], budget: number): string | null {
  const parts: string[] = [];
  let length = 0;
  let lastY: number | null = null;
  let lastRightX: number | null = null;
  let lastHeight = 12;
  let endedWithSpace = true;
  let trailingNewlines = 0;

  const push = (chunk: string): boolean => {
    if (chunk.length === 0) return true;
    length += chunk.length;
    if (length > budget) return false;
    parts.push(chunk);
    endedWithSpace = /\s$/.test(chunk);
    if (/^\n+$/.test(chunk)) {
      trailingNewlines += chunk.length;
    } else {
      const nlMatch = /\n+$/.exec(chunk);
      trailingNewlines = nlMatch ? nlMatch[0].length : 0;
    }
    return true;
  };

  for (const item of items) {
    const raw = typeof item.str === 'string' ? item.str : '';
    const x = Array.isArray(item.transform) && typeof item.transform[4] === 'number' ? item.transform[4] : null;
    const y = Array.isArray(item.transform) && typeof item.transform[5] === 'number' ? item.transform[5] : null;
    const width = typeof item.width === 'number' && item.width >= 0 ? item.width : null;
    const height = typeof item.height === 'number' && item.height > 0 ? item.height : lastHeight;

    if (raw.length > 0 && lastY !== null && y !== null) {
      const dy = Math.abs(y - lastY);
      if (dy > height * 1.6) {
        if (trailingNewlines < 2 && !push('\n'.repeat(2 - trailingNewlines))) return null;
        lastRightX = null;
      } else if (dy > height * 0.45) {
        if (trailingNewlines < 1 && !push('\n')) return null;
        lastRightX = null;
      } else if (!endedWithSpace && !/^\s/.test(raw)) {
        // Only insert a space when there is a real horizontal gap; adjacent
        // font-change runs (such as `jane@` + `example.com`) stay joined.
        const hasGap = lastRightX === null || x === null ? true : x - lastRightX > height * 0.15;
        if (hasGap && !push(' ')) return null;
      }
    }

    if (raw.length > 0) {
      if (!push(raw)) return null;
      if (y !== null) lastY = y;
      lastRightX = x !== null && width !== null ? x + width : null;
      lastHeight = height;
    }

    if (item.hasEOL && trailingNewlines === 0) {
      if (!push('\n')) return null;
      lastRightX = null;
    }
  }

  return parts.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function annotationString(obj: { str?: string } | undefined, fallback: string | undefined): string {
  const value = typeof obj?.str === 'string' ? obj.str : typeof fallback === 'string' ? fallback : '';
  return value.trim();
}

function formatFieldValue(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' || trimmed === 'Off' ? '' : trimmed;
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => formatFieldValue(entry))
      .filter((entry) => entry.length > 0)
      .join(', ');
  }
  return '';
}

function extractAnnotationLines(
  annotations: readonly AnnotationLike[],
  seenFields: Set<string>,
): string[] {
  const lines: string[] = [];
  for (const annot of annotations) {
    const contents = annotationString(annot.contentsObj, annot.contents);
    if (contents.length > 0) {
      const author = annotationString(annot.titleObj, annot.title);
      lines.push(author ? `[Note (${author})] ${contents}` : `[Note] ${contents}`);
    }
    const fieldVal = formatFieldValue(annot.fieldValue);
    if (fieldVal.length > 0) {
      const fieldName = typeof annot.fieldName === 'string' ? annot.fieldName.trim() : '';
      const key = `${fieldName}\u0000${fieldVal}`;
      if (!seenFields.has(key)) {
        seenFields.add(key);
        lines.push(fieldName ? `[Field: ${fieldName}] ${fieldVal}` : `[Field] ${fieldVal}`);
      }
    }
  }
  return lines;
}

function isPasswordError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { name?: unknown; code?: unknown };
  return record.name === 'PasswordException' || record.code === 1 || record.code === 2;
}

export interface PdfDocumentLoader {
  getDocument: typeof pdfjsLib.getDocument;
  /** Optional OCR callback for scanned PDFs (defaults to local offline Tesseract OCR). */
  ocrCanvas?: (canvas: HTMLCanvasElement) => Promise<OcrImageResult>;
}

/**
 * Extract readable text (page text, annotations, and AcroForm field values)
 * from a PDF byte buffer. Fails closed on encrypted, malformed, oversized, or
 * image-only (no text layer) PDFs.
 */
export async function extractPdfText(
  bytes: Uint8Array,
  loader: PdfDocumentLoader = pdfjsLib,
): Promise<PdfExtractResult> {
  if (bytes.length === 0) return { ok: false, reason: 'invalid-pdf' };
  if (bytes.length > MAX_PDF_GUARD_BYTES) return { ok: false, reason: 'oversized' };
  if (!hasPdfHeader(bytes)) return { ok: false, reason: 'invalid-pdf' };

  if (loader === pdfjsLib) configureLocalWorker();

  let loadingTask: ReturnType<typeof pdfjsLib.getDocument> | null = null;
  let pdf: Awaited<ReturnType<typeof pdfjsLib.getDocument>['promise']> | null = null;

  const cMapUrl =
    typeof chrome !== 'undefined' && typeof chrome.runtime?.getURL === 'function'
      ? chrome.runtime.getURL('vendor/pdfjs/cmaps/')
      : undefined;

  try {
    loadingTask = loader.getDocument({
      // Copy so transferring to the PDF.js worker does not detach caller bytes.
      data: bytes.slice(),
      ...(cMapUrl ? { cMapUrl, cMapPacked: true } : {}),
      isEvalSupported: false,
      useWorkerFetch: false,
      disableAutoFetch: true,
      disableStream: true,
      disableRange: true,
      disableFontFace: true,
      useSystemFonts: false,
      verbosity: 0,
    });
    pdf = await loadingTask.promise;
  } catch (err) {
    if (loadingTask) {
      try {
        await loadingTask.destroy();
      } catch {
        // Ignore cleanup failures after load error.
      }
    }
    return { ok: false, reason: isPasswordError(err) ? 'encrypted' : 'invalid-pdf' };
  }

  try {
    if (pdf.numPages > MAX_PDF_PAGES) return { ok: false, reason: 'oversized' };

    const pages: Array<{ number: number; text: string }> = [];
    const seenFields = new Set<string>();
    let hasPageText = false;
    let remaining = MAX_FILE_GUARD_BYTES;

    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      try {
        const textContent = await page.getTextContent();
        const body = formatPageText(textContent.items as TextItemLike[], remaining);
        if (body === null) return { ok: false, reason: 'oversized' };
        if (body.length > 0) hasPageText = true;

        let annotLines: string[] = [];
        try {
          const annotations = (await page.getAnnotations()) as AnnotationLike[];
          annotLines = extractAnnotationLines(annotations, seenFields);
        } catch {
          // Malformed annotation dictionaries should not drop valid page text.
        }

        const pageBlocks = [body, ...annotLines].filter((block) => block.length > 0);
        const pageText = pageBlocks.join('\n\n');
        if (pageText.length > 0) {
          remaining -= pageText.length + 16;
          if (remaining < 0) return { ok: false, reason: 'oversized' };
          pages.push({ number: pageNumber, text: pageText });
        }
      } finally {
        page.cleanup();
      }
    }

    // Catch any AcroForm field values that had no widget annotation on a page.
    const extraFields: string[] = [];
    if (typeof pdf.getFieldObjects === 'function') {
      try {
        const fieldObjects = await pdf.getFieldObjects();
        if (fieldObjects) {
          for (const [fieldName, entries] of Object.entries(fieldObjects)) {
            for (const entry of entries as Array<{ value?: unknown }>) {
              const val = formatFieldValue(entry.value);
              if (!val) continue;
              const key = `${fieldName.trim()}\u0000${val}`;
              if (seenFields.has(key)) continue;
              seenFields.add(key);
              extraFields.push(`[Field: ${fieldName.trim()}] ${val}`);
            }
          }
        }
      } catch {
        // Ignore AcroForm lookup errors on PDFs without valid form trees.
      }
    }

    // A scanned PDF that only has reviewer notes or form fields lacks a page
    // text layer. Try local offline OCR on up to MAX_OCR_PDF_PAGES pages before
    // refusing as empty-pdf. Reuse one OCR worker across all pages of the PDF.
    if (!hasPageText) {
      if (pdf.numPages <= MAX_OCR_PDF_PAGES && typeof document !== 'undefined') {
        let session: OcrSession | null = null;
        let runOcr: ((canvas: HTMLCanvasElement) => Promise<OcrImageResult>) | null = loader.ocrCanvas ?? null;
        if (!runOcr) {
          const started = await createOcrSession();
          if (started.ok) {
            session = started.session;
            runOcr = (c) => session!.recognize(c);
          }
        }
        if (runOcr) {
          const pageAnnotations = new Map<number, string>(pages.map((p) => [p.number, p.text]));
          const ocrPages: Array<{ number: number; text: string }> = [];
          let hasOcrText = false;
          let ocrRemaining = MAX_FILE_GUARD_BYTES;
          try {
            for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
              const page = await pdf.getPage(pageNumber);
              const canvas = document.createElement('canvas');
              let ocrText = '';
              try {
                const viewport = page.getViewport({ scale: 2 });
                canvas.width = Math.max(1, Math.floor(viewport.width));
                canvas.height = Math.max(1, Math.floor(viewport.height));
                const ctx = canvas.getContext('2d');
                if (ctx) {
                  // `intent: 'print'` disables pdf.js's `requestAnimationFrame`
                  // scheduler, which never fires in a headless MV3 offscreen document.
                  await page.render({ canvasContext: ctx, viewport, intent: 'print' }).promise;
                  const ocr = await runOcr(canvas);
                  if (ocr.ok) {
                    ocrText = ocr.text;
                    hasOcrText = true;
                  } else if (ocr.reason === 'ocr-unavailable') {
                    break;
                  } else if (ocr.reason === 'oversized') {
                    return { ok: false, reason: 'oversized' };
                  }
                }
              } finally {
                canvas.width = 0;
                canvas.height = 0;
                page.cleanup();
              }
              const annot = pageAnnotations.get(pageNumber) ?? '';
              const combined = [ocrText, annot].filter((block) => block.length > 0).join('\n\n');
              if (combined.length > 0) {
                ocrRemaining -= combined.length + 16;
                if (ocrRemaining < 0) return { ok: false, reason: 'oversized' };
                ocrPages.push({ number: pageNumber, text: combined });
              }
            }
          } finally {
            await session?.terminate();
          }
          if (hasOcrText && ocrPages.length > 0) {
            const sections =
              pdf.numPages <= 1 && ocrPages.length === 1 && extraFields.length === 0
                ? [ocrPages[0].text]
                : [
                    ...ocrPages.map((p) => `## Page ${p.number}\n\n${p.text}`),
                    ...(extraFields.length > 0 ? [`## Form fields\n\n${extraFields.join('\n')}`] : []),
                  ];
            const text = `${sections.join('\n\n')}\n`;
            if (new TextEncoder().encode(text).length > MAX_FILE_GUARD_BYTES) {
              return { ok: false, reason: 'oversized' };
            }
            return { ok: true, format: 'md', extension: '.md', mimeType: 'text/markdown', text };
          }
        }
      }
      return { ok: false, reason: 'empty-pdf' };
    }

    const sections: string[] = [];
    if (pdf.numPages <= 1 && pages.length === 1 && extraFields.length === 0) {
      sections.push(pages[0].text);
    } else {
      for (const page of pages) {
        sections.push(`## Page ${page.number}\n\n${page.text}`);
      }
      if (extraFields.length > 0) {
        sections.push(`## Form fields\n\n${extraFields.join('\n')}`);
      }
    }

    const text = `${sections.join('\n\n')}\n`;
    if (new TextEncoder().encode(text).length > MAX_FILE_GUARD_BYTES) {
      return { ok: false, reason: 'oversized' };
    }

    return {
      ok: true,
      format: 'md',
      extension: '.md',
      mimeType: 'text/markdown',
      text,
    };
  } catch (err) {
    return { ok: false, reason: isPasswordError(err) ? 'encrypted' : 'invalid-pdf' };
  } finally {
    try {
      await pdf.destroy();
    } catch {
      // Ignore cleanup failures.
    }
  }
}
