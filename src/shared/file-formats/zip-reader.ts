/**
 * Privacy Guardrail — minimal ZIP reader for Office packages
 *
 * An OOXML document is a ZIP of XML parts. This reads just enough of one to
 * hand back the parts asked for: the central directory is parsed, the wanted
 * entries are inflated with the browser's own `DecompressionStream`, and
 * nothing else is touched. No dependency, no network, no eval.
 *
 * Hardened for hostile input: entry count, inflated size and compression
 * ratio are capped, encrypted packages are refused, and a path may not leave
 * the package.
 */

export const MAX_ZIP_ENTRIES = 500;
/** Total inflated bytes allowed across the entries that are read. */
export const MAX_ZIP_UNCOMPRESSED_BYTES = 8 * 1024 * 1024;
/** Checked on entries that claim more than 4 KiB inflated. */
export const MAX_ZIP_COMPRESSION_RATIO = 100;

export type ZipFailureReason = 'invalid' | 'encrypted' | 'oversized';

export type ZipReadResult =
  | { ok: true; entries: Map<string, Uint8Array>; entryNames: string[] }
  | { ok: false; reason: ZipFailureReason };

/** The OLE2 compound-file header: what a password-protected Office file is. */
const OLE2_HEADER = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const CENTRAL_FILE_HEADER = 0x02014b50;
const LOCAL_FILE_HEADER = 0x04034b50;
const END_RECORD_SIZE = 22;
const MAX_COMMENT_LENGTH = 0xffff;
const RATIO_CHECK_FROM_BYTES = 4096;

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

function findEndRecord(view: DataView): number {
  const last = view.byteLength - END_RECORD_SIZE;
  for (let at = last; at >= 0 && at >= last - MAX_COMMENT_LENGTH; at--) {
    if (view.getUint32(at, true) === END_OF_CENTRAL_DIRECTORY) return at;
  }
  return -1;
}

/** Forward slashes, no leading slash; null when a segment climbs out. */
function normalizePath(name: string): string | null {
  const path = name.replace(/\\/g, '/').replace(/^\/+/, '');
  return path.split('/').includes('..') ? null : path;
}

/** Inflate raw deflate data, giving up once the output passes `limit`. */
async function inflate(compressed: Uint8Array, limit: number): Promise<Uint8Array | null> {
  const source = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(compressed as BufferSource);
      controller.close();
    },
  });
  const reader = source.pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/**
 * Read the entries `wantEntry` asks for. Every entry's normalized name is
 * listed in `entryNames`, read or not, so a caller can refuse a package for
 * a part it never needs to open.
 */
export async function readZipEntries(
  bytes: Uint8Array,
  wantEntry: (normalizedPath: string) => boolean,
): Promise<ZipReadResult> {
  if (bytes.length >= OLE2_HEADER.length && OLE2_HEADER.every((byte, i) => bytes[i] === byte)) {
    return { ok: false, reason: 'encrypted' };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < END_RECORD_SIZE) return { ok: false, reason: 'invalid' };
  const endRecord = findEndRecord(view);
  if (endRecord === -1) return { ok: false, reason: 'invalid' };

  const entryCount = view.getUint16(endRecord + 10, true);
  const directorySize = view.getUint32(endRecord + 12, true);
  const directoryOffset = view.getUint32(endRecord + 16, true);
  // ZIP64 sentinels: a package that large is never a document to review.
  if (entryCount === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    return { ok: false, reason: 'oversized' };
  }
  if (entryCount > MAX_ZIP_ENTRIES) return { ok: false, reason: 'oversized' };
  if (directoryOffset + directorySize > endRecord) return { ok: false, reason: 'invalid' };

  const entryNames: string[] = [];
  const wanted: ZipEntry[] = [];
  const decoder = new TextDecoder();
  let at = directoryOffset;
  for (let i = 0; i < entryCount; i++) {
    if (at + 46 > endRecord || view.getUint32(at, true) !== CENTRAL_FILE_HEADER) {
      return { ok: false, reason: 'invalid' };
    }
    const flags = view.getUint16(at + 8, true);
    if ((flags & 0x01) !== 0) return { ok: false, reason: 'encrypted' };
    const method = view.getUint16(at + 10, true);
    const compressedSize = view.getUint32(at + 20, true);
    const uncompressedSize = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const localOffset = view.getUint32(at + 42, true);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      return { ok: false, reason: 'oversized' };
    }
    if (at + 46 + nameLength > endRecord) return { ok: false, reason: 'invalid' };

    const name = normalizePath(decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength)));
    if (name === null) return { ok: false, reason: 'invalid' };
    entryNames.push(name);
    if (wantEntry(name)) wanted.push({ name, method, compressedSize, uncompressedSize, localOffset });
    at += 46 + nameLength + extraLength + commentLength;
  }

  const entries = new Map<string, Uint8Array>();
  let budget = MAX_ZIP_UNCOMPRESSED_BYTES;
  for (const entry of wanted) {
    if (entry.method !== 0 && entry.method !== 8) return { ok: false, reason: 'invalid' };
    if (entry.method === 0 && entry.compressedSize !== entry.uncompressedSize) return { ok: false, reason: 'invalid' };
    if (entry.uncompressedSize > budget) return { ok: false, reason: 'oversized' };
    if (
      entry.uncompressedSize > RATIO_CHECK_FROM_BYTES &&
      entry.compressedSize > 0 &&
      entry.uncompressedSize / entry.compressedSize > MAX_ZIP_COMPRESSION_RATIO
    ) {
      return { ok: false, reason: 'oversized' };
    }

    const local = entry.localOffset;
    if (local + 30 > bytes.length || view.getUint32(local, true) !== LOCAL_FILE_HEADER) {
      return { ok: false, reason: 'invalid' };
    }
    const dataStart = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    if (dataStart + entry.compressedSize > bytes.length) return { ok: false, reason: 'invalid' };
    const compressed = bytes.subarray(dataStart, dataStart + entry.compressedSize);

    let data: Uint8Array | null;
    try {
      // The header's sizes are claims. The stream is counted as it comes.
      data = entry.method === 0 ? compressed : await inflate(compressed, budget);
    } catch {
      return { ok: false, reason: 'invalid' };
    }
    if (data === null || data.length > budget) return { ok: false, reason: 'oversized' };
    budget -= data.length;
    entries.set(entry.name, data);
  }

  return { ok: true, entries, entryNames };
}
