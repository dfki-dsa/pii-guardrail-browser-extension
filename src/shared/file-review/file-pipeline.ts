import { detectionOptionsFromSettings } from '../detection-config';
import { EntityMap } from '../entity-map';
import {
  MAX_IMAGE_GUARD_BYTES,
  classifyUploadFile,
  encodeText,
  extractDocx,
  extractXlsx,
  ocrImageMimeType,
  parseDocument,
  prepareDocxRewrite,
  prepareXlsxRewrite,
  rebuildDocument,
  sanitizeDocument,
  sanitizeFilenamePart,
  sanitizeFilenameSpans,
  sanitizeOfficePlan,
  scanSegmentsFor,
  splitFilename,
  verifyEquivalence,
  type ConvertedSourceFormat,
  type DecodedText,
  type DetectPiiFn,
  type FileFormat,
  type OfficeFormat,
  type OfficeRewritePlan,
  type ParsedDocument,
  type Segment,
  type SegmentReplacement,
  type SegmentSpan,
  type UnsupportedFileReason,
  type WindowDetection,
} from '../file-formats';
import type { IdentityRecord, IdentityVaultData, ReplacementMode } from '../identity-vault';
import type {
  CancelDetectionRequest,
  DetectPiiRequest,
  DetectionCanceledResponse,
  ExtractPdfTextRequest,
  OcrBoxMessage,
  OcrImageRequest,
  OcrImageResultResponse,
  OcrWordMessage,
  PdfTextResultResponse,
  PiiResultResponse,
  RedactImageRequest,
  RedactImageResultResponse,
  Settings,
} from '../message-types';
import { resolveText } from '../placeholder-resolver';
import type { StoredEntityMap } from '../storage';

export interface ImageOcrState {
  originalBytes: Uint8Array;
  mimeType: string;
  words: OcrWordMessage[];
}

/** A supported text, Office, PDF, or OCR-scanned image file, ready to scan. */
export interface PreparedFile {
  name: string;
  mimeType: string;
  lastModified: number;
  format: FileFormat;
  decoded: DecodedText;
  doc: ParsedDocument;
  /** The document's segments, then the file name's. What `scanDocument` is given. */
  segments: Segment[];
  filenameSegmentIndex: number | null;
  /** Set when an Office or PDF document was converted to this text; `name` is then the output name. */
  convertedFrom?: { sourceFormat: ConvertedSourceFormat; sourceName: string };
  /** Set when an allowlisted Office document is being rewritten in place (Phase 2b). */
  officeRewrite?: OfficeRewritePlan;
  /** Set when a raster image was OCR-scanned for pixel-box redaction (Phase 4a). */
  imageOcr?: ImageOcrState;
}

export type ImageFallbackReason =
  | 'empty-image'
  | 'invalid-image'
  | 'oversized'
  | 'ocr-unavailable'
  | 'unsupported-image';

export type PrepareResult =
  | { kind: 'ready'; file: PreparedFile }
  | { kind: 'image'; reason?: ImageFallbackReason }
  | { kind: 'unsupported'; reason: UnsupportedFileReason };

export interface FileLike {
  name: string;
  type: string;
  size: number;
  lastModified: number;
}

/** Read a file's bytes. `Blob.arrayBuffer` where it exists, `FileReader` where it does not. */
export function readFileBytes(file: Blob): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === 'function') {
    return file.arrayBuffer().then((buffer) => new Uint8Array(buffer));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error('The file could not be read.'));
    reader.readAsArrayBuffer(file);
  });
}

/**
 * Classify, decode and parse one text file. The bytes never leave the
 * caller's context; only projection text is later sent for detection. An
 * Office package is not read here: `prepareOfficeFromBytes` converts it.
 */
export function prepareFileFromBytes(file: FileLike, bytes: Uint8Array): PrepareResult {
  const classified = classifyUploadFile(file, bytes);
  if (classified.kind === 'image') return { kind: 'image' };
  if (classified.kind === 'office' || classified.kind === 'pdf') {
    return { kind: 'unsupported', reason: 'unsupported-type' };
  }
  if (classified.kind === 'unsupported') return classified;
  if (!classified.decoded) return { kind: 'unsupported', reason: 'encoding' };

  const doc = parseDocument(classified.format, classified.decoded.text);
  const { segments, filenameSegmentIndex } = scanSegmentsFor(doc, file.name);
  return {
    kind: 'ready',
    file: {
      name: file.name,
      mimeType: file.type,
      lastModified: file.lastModified,
      format: classified.format,
      decoded: classified.decoded,
      doc,
      segments,
      filenameSegmentIndex,
    },
  };
}

const OFFICE_MIME: Record<OfficeFormat, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

/**
 * Prepare an Office package for review. Allowlisted packages are rewritten in
 * place (keeping layout and stripping metadata — Phase 2b); packages with any
 * non-allowlisted part or construct fall back to Phase 2a converted-text export.
 */
export async function prepareOfficeFromBytes(
  file: FileLike,
  officeFormat: OfficeFormat,
  bytes: Uint8Array,
): Promise<PrepareResult> {
  const rewritten = await (officeFormat === 'docx' ? prepareDocxRewrite(bytes) : prepareXlsxRewrite(bytes));
  if (rewritten.ok) {
    const doc: ParsedDocument = {
      format: 'txt',
      source: '',
      segments: rewritten.plan.segments,
      fallbackPlainText: false,
    };
    const { segments, filenameSegmentIndex } = scanSegmentsFor(doc, file.name);
    return {
      kind: 'ready',
      file: {
        name: file.name,
        mimeType: file.type || OFFICE_MIME[officeFormat],
        lastModified: file.lastModified,
        format: 'txt',
        decoded: { kind: 'text', text: '', encoding: 'utf-8', bom: new Uint8Array(0) },
        doc,
        segments,
        filenameSegmentIndex,
        officeRewrite: rewritten.plan,
      },
    };
  }
  if (rewritten.reason !== 'fallback-text') {
    return { kind: 'unsupported', reason: rewritten.reason };
  }

  const extracted = await (officeFormat === 'docx' ? extractDocx(bytes) : extractXlsx(bytes));
  if (!extracted.ok) return { kind: 'unsupported', reason: extracted.reason };

  const name = `${splitFilename(file.name).stem}${extracted.extension}`;
  const doc = parseDocument(extracted.format, extracted.text);
  const { segments, filenameSegmentIndex } = scanSegmentsFor(doc, name);
  return {
    kind: 'ready',
    file: {
      name,
      mimeType: extracted.mimeType,
      lastModified: file.lastModified,
      format: extracted.format,
      decoded: { kind: 'text', text: extracted.text, encoding: 'utf-8', bom: new Uint8Array(0) },
      doc,
      segments,
      filenameSegmentIndex,
      convertedFrom: { sourceFormat: officeFormat, sourceName: file.name },
    },
  };
}

export type PdfExtractFn = (bytes: Uint8Array) => Promise<PdfTextResultResponse['payload']>;

/** Encode raw bytes as base64 in chunks so large buffers never overflow the call stack. */
export function encodeBase64Bytes(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Send PDF bytes to the extension's offscreen document for local text extraction. */
export function createRuntimePdfExtractor(): PdfExtractFn {
  return async (bytes) => {
    const request: ExtractPdfTextRequest = {
      type: 'EXTRACT_PDF_TEXT',
      payload: { bytesBase64: encodeBase64Bytes(bytes) },
    };
    const response = (await chrome.runtime.sendMessage(request)) as PdfTextResultResponse | undefined;
    if (!response || response.type !== 'PDF_TEXT_RESULT' || !response.payload) {
      return { ok: false, reason: 'invalid-pdf' };
    }
    return response.payload;
  };
}

/**
 * Convert a PDF to Markdown text and prepare that text for review. Nothing
 * of the original PDF is kept.
 */
export async function preparePdfFromBytes(
  file: FileLike,
  bytes: Uint8Array,
  extractPdf: PdfExtractFn = createRuntimePdfExtractor(),
): Promise<PrepareResult> {
  const extracted = await extractPdf(bytes);
  if (!extracted.ok) return { kind: 'unsupported', reason: extracted.reason };

  const name = `${splitFilename(file.name).stem}${extracted.extension}`;
  const doc = parseDocument(extracted.format, extracted.text);
  const { segments, filenameSegmentIndex } = scanSegmentsFor(doc, name);
  return {
    kind: 'ready',
    file: {
      name,
      mimeType: extracted.mimeType,
      lastModified: file.lastModified,
      format: extracted.format,
      decoded: { kind: 'text', text: extracted.text, encoding: 'utf-8', bom: new Uint8Array(0) },
      doc,
      segments,
      filenameSegmentIndex,
      convertedFrom: { sourceFormat: 'pdf', sourceName: file.name },
    },
  };
}

export type ImageOcrFn = (bytes: Uint8Array, mimeType: string) => Promise<OcrImageResultResponse['payload']>;
export type ImageRedactFn = (
  bytes: Uint8Array,
  mimeType: string,
  boxes: readonly OcrBoxMessage[],
) => Promise<{ ok: true; bytes: Uint8Array; mimeType: 'image/png' } | { ok: false; reason: 'invalid-image' }>;

export function decodeBase64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Send image bytes to the offscreen document for local offline OCR. */
export function createRuntimeImageOcr(): ImageOcrFn {
  return async (bytes, mimeType) => {
    try {
      const request: OcrImageRequest = {
        type: 'OCR_IMAGE',
        payload: { bytesBase64: encodeBase64Bytes(bytes), mimeType },
      };
      const response = (await chrome.runtime.sendMessage(request)) as OcrImageResultResponse | undefined;
      if (!response || response.type !== 'OCR_IMAGE_RESULT' || !response.payload) {
        return { ok: false, reason: 'ocr-unavailable' };
      }
      return response.payload;
    } catch {
      return { ok: false, reason: 'ocr-unavailable' };
    }
  };
}

/** Send image bytes + redaction boxes to the offscreen document for canvas pixel-redaction. */
export function createRuntimeImageRedactor(): ImageRedactFn {
  return async (bytes, mimeType, boxes) => {
    try {
      const request: RedactImageRequest = {
        type: 'REDACT_IMAGE',
        payload: { bytesBase64: encodeBase64Bytes(bytes), mimeType, boxes: [...boxes] },
      };
      const response = (await chrome.runtime.sendMessage(request)) as RedactImageResultResponse | undefined;
      if (!response || response.type !== 'REDACT_IMAGE_RESULT' || !response.payload || !response.payload.ok) {
        return { ok: false, reason: 'invalid-image' };
      }
      return {
        ok: true,
        bytes: decodeBase64Bytes(response.payload.bytesBase64),
        mimeType: response.payload.mimeType,
      };
    } catch {
      return { ok: false, reason: 'invalid-image' };
    }
  };
}

/**
 * Snap detected body spans on an OCR image to the full OCR word boundaries
 * that `boxesForSpans` will actually black out, and merge any newly-overlapping
 * body spans. This keeps the review UI 1-to-1 with the redacted PNG even when
 * OCR misreads a single character inside an email or identifier.
 */
export function alignSpansToOcrWords(
  prepared: PreparedFile,
  spans: readonly SegmentSpan[],
): SegmentSpan[] {
  if (!prepared.imageOcr || spans.length === 0) return [...spans];
  const words = prepared.imageOcr.words;
  if (words.length === 0) return [...spans];

  const filenameIdx = prepared.filenameSegmentIndex;
  const filenameSpans: SegmentSpan[] = [];
  const expandedBody: SegmentSpan[] = [];

  for (const span of spans) {
    if (span.segmentIndex === filenameIdx) {
      filenameSpans.push(span);
      continue;
    }
    const segment = prepared.segments[span.segmentIndex];
    if (!segment) {
      expandedBody.push(span);
      continue;
    }
    let startChar = span.startChar;
    let endChar = span.endChar;
    for (const word of words) {
      if (span.startChar < word.end && span.endChar > word.start) {
        if (word.start < startChar) startChar = word.start;
        if (word.end > endChar) endChar = word.end;
      }
    }
    if (startChar !== span.startChar || endChar !== span.endChar) {
      expandedBody.push({
        ...span,
        startChar,
        endChar,
        text: segment.value.slice(startChar, endChar),
      });
    } else {
      expandedBody.push(span);
    }
  }

  expandedBody.sort((a, b) => a.segmentIndex - b.segmentIndex || a.startChar - b.startChar || b.score - a.score);
  const mergedBody: SegmentSpan[] = [];
  for (const span of expandedBody) {
    const prev = mergedBody[mergedBody.length - 1];
    if (prev && prev.segmentIndex === span.segmentIndex && span.startChar < prev.endChar) {
      const endChar = Math.max(prev.endChar, span.endChar);
      const winner = span.score > prev.score ? span : prev;
      const segment = prepared.segments[prev.segmentIndex];
      mergedBody[mergedBody.length - 1] = {
        ...winner,
        startChar: prev.startChar,
        endChar,
        text: segment ? segment.value.slice(prev.startChar, endChar) : winner.text,
        selectedByDefault: prev.selectedByDefault || span.selectedByDefault,
      };
    } else {
      mergedBody.push(span);
    }
  }

  return [...mergedBody, ...filenameSpans];
}

/** Map approved PII spans in OCR text to the pixel bounding boxes of overlapping OCR words. */
export function boxesForSpans(
  words: readonly OcrWordMessage[],
  spans: readonly SegmentSpan[],
  filenameSegmentIndex: number | null = null,
): OcrBoxMessage[] {
  const boxes: OcrBoxMessage[] = [];
  for (const word of words) {
    const hit = spans.some(
      (span) =>
        span.segmentIndex !== filenameSegmentIndex &&
        span.startChar < word.end &&
        span.endChar > word.start,
    );
    if (hit) boxes.push(word.bbox);
  }
  return boxes;
}

/**
 * OCR a raster image locally and prepare its text for review. If OCR finds no
 * readable text or OCR assets are unavailable, returns `{ kind: 'image' }` so
 * the caller's existing image prompt handles it (never claiming it is clean).
 */
export async function prepareImageFromBytes(
  file: FileLike,
  bytes: Uint8Array,
  mimeType: string,
  ocrImage: ImageOcrFn = createRuntimeImageOcr(),
): Promise<PrepareResult> {
  const ocr = await ocrImage(bytes, mimeType);
  if (!ocr.ok) return { kind: 'image', reason: ocr.reason };

  const outName = `${splitFilename(file.name).stem}.png`;
  const doc = parseDocument('txt', ocr.text);
  const { segments, filenameSegmentIndex } = scanSegmentsFor(doc, outName);
  return {
    kind: 'ready',
    file: {
      name: outName,
      mimeType: 'image/png',
      lastModified: file.lastModified,
      format: 'txt',
      decoded: { kind: 'text', text: ocr.text, encoding: 'utf-8', bom: new Uint8Array(0) },
      doc,
      segments,
      filenameSegmentIndex,
      imageOcr: { originalBytes: bytes, mimeType, words: ocr.words },
    },
  };
}

/** Render a redacted PNG (solid boxes over approved OCR words, EXIF stripped). */
export async function redactPreparedImage(
  prepared: PreparedFile,
  approvedSpans: readonly SegmentSpan[],
  redactImage: ImageRedactFn = createRuntimeImageRedactor(),
  outputFilename?: string,
): Promise<{ ok: true; bytes: Uint8Array; filename: string; mimeType: 'image/png'; replacedCount: number } | { ok: false; reason: string }> {
  if (!prepared.imageOcr) return { ok: false, reason: 'Not an OCR image.' };
  const boxes = boxesForSpans(prepared.imageOcr.words, approvedSpans, prepared.filenameSegmentIndex);
  const result = await redactImage(prepared.imageOcr.originalBytes, prepared.imageOcr.mimeType, boxes);
  if (!result.ok) return { ok: false, reason: 'The image could not be redacted.' };
  return {
    ok: true,
    bytes: result.bytes,
    filename: outputFilename ?? prepared.name,
    mimeType: 'image/png',
    replacedCount: approvedSpans.length,
  };
}

export async function prepareFile(
  file: File,
  options: { extractPdf?: PdfExtractFn; ocrImage?: ImageOcrFn } = {},
): Promise<PrepareResult> {
  // Decide by name and size before reading: an oversized or unsupported file is
  // never loaded into memory here.
  const early = classifyUploadFile(file);
  if (early.kind === 'image') {
    if (file.size > MAX_IMAGE_GUARD_BYTES) return { kind: 'image', reason: 'oversized' };
    if (file.size <= 0) return { kind: 'image', reason: 'invalid-image' };
    const mimeType = ocrImageMimeType(file);
    if (!mimeType) return { kind: 'image', reason: 'unsupported-image' };
    const bytes = await readFileBytes(file);
    return prepareImageFromBytes(file, bytes, mimeType, options.ocrImage);
  }
  if (early.kind === 'unsupported') return early;
  const bytes = await readFileBytes(file);
  if (early.kind === 'office') return prepareOfficeFromBytes(file, early.officeFormat, bytes);
  if (early.kind === 'pdf') return preparePdfFromBytes(file, bytes, options.extractPdf);
  return prepareFileFromBytes(file, bytes);
}

let requestCounter = 0;

/**
 * A `DetectPiiFn` that sends one `DETECT_PII` per window through the
 * extension's existing message path, with its own request id, and cancels the
 * request in flight when the signal aborts.
 *
 * A failed detection is reported two ways, depending on where it failed: the
 * offscreen document answers with `payload.error`, the service worker with a
 * top-level `error`. Both are read, so neither is mistaken for "no spans".
 */
export function createRuntimeDetect(getSettings: () => Settings): DetectPiiFn {
  return async (text, signal): Promise<WindowDetection> => {
    const requestId = `pg_file_${++requestCounter}_${Date.now()}`;
    const request: DetectPiiRequest = {
      type: 'DETECT_PII',
      payload: { text, requestId, config: detectionOptionsFromSettings(getSettings()) },
    };

    const onAbort = (): void => {
      const cancel: CancelDetectionRequest = { type: 'CANCEL_DETECTION', payload: { requestId } };
      try {
        void chrome.runtime.sendMessage(cancel).catch(() => undefined);
      } catch {
        // A stale context cannot cancel; the scan is abandoned either way.
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const response = (await chrome.runtime.sendMessage(request)) as
        | PiiResultResponse
        | DetectionCanceledResponse
        | undefined;

      if (response?.type === 'DETECTION_CANCELED') return { spans: [], canceled: true };
      if (!response || response.type !== 'PII_RESULT' || !response.payload) {
        return { spans: [], error: 'Invalid response from the detection pipeline.' };
      }

      const error = response.payload.error ?? (response as { error?: string }).error;
      return {
        spans: Array.isArray(response.payload.spans) ? response.payload.spans : [],
        ...(typeof error === 'string' ? { error: error || 'Detection failed.' } : {}),
        nerParticipated: response.payload.nerParticipated === true,
      };
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  };
}

/** A deep copy of the vault, so a file that fails its checks leaves no records behind. */
export function cloneVault(vault: IdentityVaultData): IdentityVaultData {
  return typeof structuredClone === 'function'
    ? structuredClone(vault)
    : (JSON.parse(JSON.stringify(vault)) as IdentityVaultData);
}

export interface SanitizeContext {
  /** The identity vault when it is on. Never mutated: a copy is worked on. */
  vault?: IdentityVaultData;
  defaultMode: ReplacementMode;
  /** The conversation EntityMap. Never mutated: a copy is worked on. */
  entityMap?: EntityMap;
}

export type SanitizedFile =
  | {
      ok: true;
      text: string;
      bytes: Uint8Array;
      filename: string;
      /** The copy of the vault with this file's records in it. Save it; it replaces the original. */
      vault?: IdentityVaultData;
      /** The copy of the EntityMap with this file's replacements in it. */
      entityMap: EntityMap;
      recordsCreated: IdentityRecord[];
      typeChanged: number[];
      formulaGuarded: number[];
      replacedCount: number;
      tokens: string[];
    }
  | { ok: false; reason: string };

/**
 * Replace the approved spans and rebuild the file, on copies of the vault and
 * the EntityMap. The caller adopts the copies only when the result is `ok`;
 * a file that fails its equivalence check changes nothing.
 */
export function sanitizePreparedFile(
  prepared: PreparedFile,
  approvedSpans: readonly SegmentSpan[],
  context: SanitizeContext,
): SanitizedFile {
  const vault = context.vault ? cloneVault(context.vault) : undefined;
  const entityMap = new EntityMap(context.entityMap?.toStored());

  if (prepared.imageOcr) {
    // Pixel-redacted images paint solid boxes over body text (no body tokens
    // added to the vault), while any approved spans in the filename stem are
    // still replaced normally so the output filename is sanitized too.
    const filenameSpans =
      prepared.filenameSegmentIndex === null
        ? []
        : approvedSpans.filter((span) => span.segmentIndex === prepared.filenameSegmentIndex);
    const nameResult = sanitizeFilenameSpans(prepared.segments, filenameSpans, {
      filename: prepared.name,
      entityMap,
      ...(vault ? { vault: { data: vault, defaultMode: context.defaultMode } } : {}),
    });
    return {
      ok: true,
      text: '',
      bytes: new Uint8Array(0),
      filename: nameResult.filename,
      ...(vault ? { vault } : {}),
      entityMap: nameResult.entityMap,
      recordsCreated: nameResult.recordsCreated,
      typeChanged: [],
      formulaGuarded: [],
      replacedCount: approvedSpans.length,
      tokens: nameResult.tokens,
    };
  }

  if (prepared.officeRewrite) {
    const result = sanitizeOfficePlan(prepared.officeRewrite, prepared.segments, approvedSpans, {
      filename: prepared.name,
      entityMap,
      ...(vault ? { vault: { data: vault, defaultMode: context.defaultMode } } : {}),
    });
    if (!result.ok) return result;
    return {
      ok: true,
      text: '',
      bytes: result.bytes,
      filename: result.filename ?? prepared.name,
      ...(vault ? { vault } : {}),
      entityMap: result.entityMap,
      recordsCreated: result.recordsCreated,
      typeChanged: [],
      formulaGuarded: [],
      replacedCount: result.replacedCount,
      tokens: result.tokens,
    };
  }

  const result = sanitizeDocument(prepared.doc, prepared.segments, approvedSpans, {
    filename: prepared.name,
    entityMap,
    ...(vault ? { vault: { data: vault, defaultMode: context.defaultMode } } : {}),
  });
  if (!result.ok) return result;

  return {
    ok: true,
    text: result.text,
    bytes: encodeText(result.text, prepared.decoded.encoding, prepared.decoded.bom),
    filename: result.filename ?? prepared.name,
    ...(vault ? { vault } : {}),
    entityMap: result.entityMap,
    recordsCreated: result.recordsCreated,
    typeChanged: result.typeChanged,
    formulaGuarded: result.formulaGuarded,
    replacedCount: result.replacedCount,
    tokens: result.tokens,
  };
}

/** The output as a `File` with the original's type and timestamp. */
export function toOutputFile(prepared: PreparedFile, sanitized: { bytes: Uint8Array; filename: string }): File {
  return new File([sanitized.bytes as BlobPart], sanitized.filename, {
    type: prepared.mimeType,
    lastModified: prepared.lastModified,
  });
}

export type RestoredFile =
  | { ok: true; text: string; bytes: Uint8Array; filename: string; restoredSegments: number }
  | { ok: false; reason: string };

/**
 * The reverse of sanitizing, for a file a model wrote: put originals back
 * wherever a replacement the vault knows appears. Structured files are
 * restored value by value and must keep their structure, as when sanitizing.
 * A JSON number that became a string on the way out stays a string. A CSV
 * cell gets its original back as it was, with no formula guard.
 */
export function restorePreparedFile(prepared: PreparedFile, vault: IdentityVaultData): RestoredFile {
  // Only records whose replacement could appear somewhere in the file or its
  // name can matter. This is a cheap pre-filter and must never be stricter
  // than `resolveText` itself, so it looks at the decoded values (a
  // JSON file may spell `Müller` as `Müller` and `/` as `\/`) and is
  // loose about how a model rewrote a placeholder: case, brackets, and the
  // separator before the number are all ignored.
  const decoded = `${prepared.segments.map((segment) => segment.value).join('\n')}\n${prepared.name}`.toLowerCase();
  const collapsed = decoded.replace(/[\s_\-[\]]+/g, '');
  const nameLower = prepared.name.toLowerCase();

  // A synthetic value cannot always be written into a file name as it is:
  // `J/P: "Park"` went out as `J_P_ _Park_`, each character a file name may
  // not hold replaced by an underscore. That spelling is what a file coming
  // back carries in its name, so it is a reverse key too — for the name only.
  const filenameAliases = new Map<IdentityRecord, string>();
  const aliasOriginals = new Map<string, Set<string>>();
  for (const record of vault.records) {
    if (record.syntheticValue.length === 0) continue;
    const alias = sanitizeFilenamePart(record.syntheticValue);
    // Nothing but underscores and spaces would match any underscore at all.
    if (alias === record.syntheticValue || !/[^\s_]/u.test(alias)) continue;
    filenameAliases.set(record, alias);
    const originals = aliasOriginals.get(alias) ?? new Set<string>();
    originals.add(record.originalText);
    aliasOriginals.set(alias, originals);
  }

  const relevant: IdentityVaultData = {
    ...vault,
    records: vault.records.filter((record) => {
      const alias = filenameAliases.get(record);
      return (
        collapsed.includes(record.placeholder.toLowerCase().replace(/[\s_\-[\]]+/g, '')) ||
        (record.syntheticValue.length > 0 && decoded.includes(record.syntheticValue.toLowerCase())) ||
        (alias !== undefined && nameLower.includes(alias.toLowerCase()))
      );
    }),
  };

  // Both forms of a record are reverse keys: the placeholder, matched in the
  // tolerant forms a model may have rewritten it to, and the synthetic value,
  // matched literally on whole-word boundaries. Built from a plain object and
  // not with `addExternal`, which keeps one key per original.
  const reverse: StoredEntityMap = {};
  for (const record of relevant.records) {
    reverse[record.placeholder] = record.originalText;
    if (record.syntheticValue.length > 0) reverse[record.syntheticValue] = record.originalText;
  }
  const entityMap = new EntityMap(reverse);

  // The file name's own map adds the file-name spellings. One that two
  // different originals share says nothing about which is meant, and one that
  // is some record's value as written already has its meaning; neither is added.
  const filenameReverse: StoredEntityMap = { ...reverse };
  for (const record of relevant.records) {
    const alias = filenameAliases.get(record);
    if (alias === undefined || alias in reverse) continue;
    if ((aliasOriginals.get(alias)?.size ?? 0) > 1) continue;
    filenameReverse[alias] = record.originalText;
  }
  const filenameEntityMap = new EntityMap(filenameReverse);

  const replacements: SegmentReplacement[] = [];
  let restoredName = prepared.name;
  if (relevant.records.length > 0) {
    for (const segment of prepared.segments) {
      if (segment.value.length === 0) continue;
      if (segment.role === 'filename') {
        // In a name an underscore separates words: `Jordan Park_notes`.
        const restored = resolveText(segment.value, filenameEntityMap, { underscoreAsBoundary: true }).deAnonText;
        if (restored === segment.value) continue;
        const extension = prepared.name.slice(segment.value.length);
        const stem = sanitizeFilenamePart(restored);
        restoredName = `${/^[\s.]*$/.test(stem) ? 'file' : stem}${extension}`;
        continue;
      }
      const restored = resolveText(segment.value, entityMap).deAnonText;
      if (restored === segment.value) continue;
      replacements.push({ segmentIndex: segment.index, value: restored });
    }
  }

  // No formula guard here. The guard keeps a replacement from turning an inert
  // cell into a formula; what goes in now are the user's own values, and a
  // phone number that was `+49 30 1234567` has to come back as exactly that.
  const asWritten = { guardFormulas: false };
  const rebuilt = rebuildDocument(prepared.doc, replacements, asWritten);
  const equivalence = verifyEquivalence(prepared.doc, rebuilt.text, replacements, asWritten);
  if (!equivalence.ok) return { ok: false, reason: equivalence.reason };

  return {
    ok: true,
    text: rebuilt.text,
    bytes: encodeText(rebuilt.text, prepared.decoded.encoding, prepared.decoded.bom),
    filename: restoredName,
    restoredSegments: replacements.length + (restoredName !== prepared.name ? 1 : 0),
  };
}

/** Human wording for why an image could not be OCR-reviewed. */
export function imageFallbackReasonText(reason?: ImageFallbackReason): string {
  switch (reason) {
    case 'oversized':
      return 'it is larger than 5 MB (resize it and try again)';
    case 'ocr-unavailable':
      return 'local OCR models are not available in this build';
    case 'unsupported-image':
      return 'this image format is not supported (use PNG, JPEG, WebP, or BMP)';
    case 'empty-image':
      return 'it contains no readable text';
    case 'invalid-image':
      return 'it could not be read as an image';
    default:
      return 'images of this kind cannot be read here';
  }
}

/** Human wording for why a file is not reviewed. */
export function unsupportedReasonText(reason: UnsupportedFileReason | 'directory' | 'too-many'): string {
  switch (reason) {
    case 'oversized':
      return 'it is larger than 1 MB';
    case 'binary':
      return 'it is not a text file';
    case 'encoding':
      return 'its text encoding is not UTF-8 or UTF-16';
    case 'encrypted':
      return 'it is password-protected or encrypted';
    case 'invalid-office':
      return 'it contains macros, signatures, or could not be read as an Office document';
    case 'empty-office':
      return 'it contains no readable text';
    case 'invalid-pdf':
      return 'it could not be read as a PDF';
    case 'empty-pdf':
      return 'it contains no readable text';
    case 'directory':
      return 'folders are not reviewed';
    case 'too-many':
      return 'more than 10 files were attached at once';
    default:
      return 'this file type is not reviewed yet';
  }
}
