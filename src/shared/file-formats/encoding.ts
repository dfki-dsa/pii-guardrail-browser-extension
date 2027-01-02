import type { FileFormat } from './types';

/** Largest file the upload guard reads: 1 MiB, of bytes and of decoded text. */
export const MAX_FILE_GUARD_BYTES = 1_048_576;
/** Most files reviewed in one attach, drop or paste. */
export const MAX_FILE_GUARD_FILES = 10;
/** Largest Office package read: 5 MiB compressed. Its extracted text is still held to `MAX_FILE_GUARD_BYTES`. */
export const MAX_OFFICE_GUARD_BYTES = 5 * 1024 * 1024;
/** Largest PDF read: 5 MiB raw bytes. Its extracted text is still held to `MAX_FILE_GUARD_BYTES`. */
export const MAX_PDF_GUARD_BYTES = 5 * 1024 * 1024;
/** Largest raster image read for local OCR: 5 MiB raw bytes. */
export const MAX_IMAGE_GUARD_BYTES = 5 * 1024 * 1024;

/** Office formats converted to text before review (ADR-0003, Phase 2a). */
export type OfficeFormat = 'docx' | 'xlsx';
/** Formats converted to text before review (ADR-0003, Phases 2a & 3a). */
export type ConvertedSourceFormat = OfficeFormat | 'pdf';

export type TextEncodingName = 'utf-8' | 'utf-16le' | 'utf-16be';

export interface DecodedText {
  kind: 'text';
  /** The decoded text, without its byte-order mark. */
  text: string;
  encoding: TextEncodingName;
  /** The exact BOM bytes the file started with; empty when it had none. */
  bom: Uint8Array;
}

/**
 * `binary`: the content holds NUL, whatever the extension says.
 * `encoding-error`: not UTF-8 and not BOM-marked UTF-16 — a Windows-1252
 * export, for one. Phase 1 refuses these instead of guessing.
 */
export type DecodeResult =
  | DecodedText
  | { kind: 'binary' }
  | { kind: 'encoding-error' }
  | { kind: 'oversized' };

const UTF8_BOM = [0xef, 0xbb, 0xbf];
const UTF16LE_BOM = [0xff, 0xfe];
const UTF16BE_BOM = [0xfe, 0xff];

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

function decodeFatal(label: 'utf-8' | 'utf-16le', bytes: Uint8Array): string | null {
  try {
    // ignoreBOM keeps a second U+FEFF as content; the real BOM is cut off by the caller.
    return new TextDecoder(label, { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

function swapBytePairs(bytes: Uint8Array): Uint8Array {
  const swapped = new Uint8Array(bytes.length);
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    swapped[i] = bytes[i + 1];
    swapped[i + 1] = bytes[i];
  }
  return swapped;
}

/**
 * Decode a text file strictly: UTF-8 with or without BOM, or UTF-16 with BOM.
 * Nothing is replaced or guessed, so `encodeText` on the result gives back the
 * same bytes.
 */
export function decodeTextBytes(bytes: Uint8Array): DecodeResult {
  if (bytes.length > MAX_FILE_GUARD_BYTES) return { kind: 'oversized' };

  let encoding: TextEncodingName = 'utf-8';
  let bomLength = 0;
  if (startsWith(bytes, UTF8_BOM)) {
    bomLength = UTF8_BOM.length;
  } else if (startsWith(bytes, UTF16LE_BOM)) {
    encoding = 'utf-16le';
    bomLength = UTF16LE_BOM.length;
  } else if (startsWith(bytes, UTF16BE_BOM)) {
    encoding = 'utf-16be';
    bomLength = UTF16BE_BOM.length;
  }

  const bom = bytes.slice(0, bomLength);
  const body = bytes.subarray(bomLength);
  let text: string | null;

  if (encoding === 'utf-8') {
    // UTF-16 without a BOM, UTF-32, and real binary formats all land here.
    if (body.includes(0)) return { kind: 'binary' };
    text = decodeFatal('utf-8', body);
  } else {
    // An odd byte count cannot be UTF-16; a fatal decoder is not relied on to say so.
    if (body.length % 2 !== 0) return { kind: 'encoding-error' };
    text = decodeFatal('utf-16le', encoding === 'utf-16be' ? swapBytePairs(body) : body);
  }

  if (text === null) return { kind: 'encoding-error' };
  if (text.includes('\u0000')) return { kind: 'binary' };
  if (text.length > MAX_FILE_GUARD_BYTES) return { kind: 'oversized' };

  return { kind: 'text', text, encoding, bom };
}

/** Encode text back in the encoding it was read in, with the same BOM bytes. */
export function encodeText(
  text: string,
  encoding: TextEncodingName,
  bom: Uint8Array = new Uint8Array(0),
): Uint8Array {
  if (encoding === 'utf-8') {
    const body = new TextEncoder().encode(text);
    const out = new Uint8Array(bom.length + body.length);
    out.set(bom, 0);
    out.set(body, bom.length);
    return out;
  }

  const out = new Uint8Array(bom.length + text.length * 2);
  out.set(bom, 0);
  const littleEndian = encoding === 'utf-16le';
  let at = bom.length;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    const low = unit & 0xff;
    const high = unit >> 8;
    out[at++] = littleEndian ? low : high;
    out[at++] = littleEndian ? high : low;
  }
  return out;
}

const TEXT_FORMAT_BY_EXTENSION: Readonly<Record<string, FileFormat>> = {
  '.txt': 'txt',
  '.md': 'md',
  '.csv': 'csv',
  '.json': 'json',
};

const OFFICE_FORMAT_BY_EXTENSION: Readonly<Record<string, OfficeFormat>> = {
  '.docx': 'docx',
  '.xlsx': 'xlsx',
};

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.bmp',
]);

const OCR_IMAGE_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
};

const OCR_IMAGE_MIMES: ReadonlySet<string> = new Set(Object.values(OCR_IMAGE_MIME_BY_EXTENSION));

/** True for raster images supported by local OCR within `MAX_IMAGE_GUARD_BYTES`. */
export function ocrImageMimeType(file: UploadFileDescriptor): string | null {
  if (file.size <= 0 || file.size > MAX_IMAGE_GUARD_BYTES) return null;
  const ext = fileExtension(file.name);
  if (ext in OCR_IMAGE_MIME_BY_EXTENSION) return OCR_IMAGE_MIME_BY_EXTENSION[ext];
  if (ext === '' && typeof file.type === 'string') {
    const lower = file.type.toLowerCase();
    if (OCR_IMAGE_MIMES.has(lower)) return lower;
  }
  return null;
}

export type UnsupportedFileReason =
  /** A type that is not read: `.doc`, `.docm`, anything unknown. */
  | 'unsupported-type'
  | 'oversized'
  | 'binary'
  | 'encoding'
  /** A document that is password-protected. */
  | 'encrypted'
  /** An Office package with macros or a signature, or one that could not be read. */
  | 'invalid-office'
  /** An Office package with no text in it. */
  | 'empty-office'
  /** A PDF that could not be read. */
  | 'invalid-pdf'
  /** A PDF with no extractable text layer (for example a scan). */
  | 'empty-pdf';

export type UploadFileClass =
  | {
      kind: 'text';
      format: FileFormat;
      /** Present when the bytes were supplied and passed the content check. */
      decoded?: DecodedText;
    }
  | { kind: 'image' }
  /** Converted to text by `extractDocx` / `extractXlsx` before review. */
  | { kind: 'office'; officeFormat: OfficeFormat }
  /** Converted to text by the offscreen PDF extractor before review. */
  | { kind: 'pdf' }
  | { kind: 'unsupported'; reason: UnsupportedFileReason };

export interface UploadFileDescriptor {
  name: string;
  /** `File.type`. Consulted only to recognise an image that has no extension. */
  type?: string;
  size: number;
}

/** Lower-cased extension with its dot, or `''`. A leading dot alone is not an extension. */
export function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot).toLowerCase();
}

/**
 * Decide what the upload guard does with a file. The type comes from the
 * extension; `File.type` is not trusted, since a `.csv` reports a spreadsheet
 * MIME type on some systems. With `bytes` supplied the content check runs
 * too, so a `.txt` full of NUL or in a legacy encoding is reported as
 * unsupported rather than read.
 */
export function classifyUploadFile(
  file: UploadFileDescriptor,
  bytes?: Uint8Array,
): UploadFileClass {
  const extension = fileExtension(file.name);

  if (IMAGE_EXTENSIONS.has(extension)) return { kind: 'image' };
  if (extension === '' && typeof file.type === 'string' && /^image\//i.test(file.type)) {
    return { kind: 'image' };
  }

  const officeFormat = OFFICE_FORMAT_BY_EXTENSION[extension];
  if (officeFormat) {
    if (file.size > MAX_OFFICE_GUARD_BYTES || (bytes && bytes.length > MAX_OFFICE_GUARD_BYTES)) {
      return { kind: 'unsupported', reason: 'oversized' };
    }
    return { kind: 'office', officeFormat };
  }

  if (extension === '.pdf') {
    if (file.size > MAX_PDF_GUARD_BYTES || (bytes && bytes.length > MAX_PDF_GUARD_BYTES)) {
      return { kind: 'unsupported', reason: 'oversized' };
    }
    return { kind: 'pdf' };
  }

  const format = TEXT_FORMAT_BY_EXTENSION[extension];
  if (!format) return { kind: 'unsupported', reason: 'unsupported-type' };

  if (file.size > MAX_FILE_GUARD_BYTES || (bytes && bytes.length > MAX_FILE_GUARD_BYTES)) {
    return { kind: 'unsupported', reason: 'oversized' };
  }
  if (!bytes) return { kind: 'text', format };

  const decoded = decodeTextBytes(bytes);
  switch (decoded.kind) {
    case 'text':
      return { kind: 'text', format, decoded };
    case 'binary':
      return { kind: 'unsupported', reason: 'binary' };
    case 'oversized':
      return { kind: 'unsupported', reason: 'oversized' };
    default:
      return { kind: 'unsupported', reason: 'encoding' };
  }
}
