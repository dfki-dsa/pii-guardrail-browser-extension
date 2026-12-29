/**
 * Privacy Guardrail — minimal synchronous ZIP writer for Office packages
 *
 * Writes valid stored (method 0) ZIP archives with IEEE CRC-32 checksums and
 * UTF-8 entry names. Synchronous so dry-run previews and in-place Office
 * rebuilds stay simple and zero-dependency.
 */

export interface ZipWriteEntry {
  name: string;
  data: Uint8Array;
}

const LOCAL_FILE_HEADER = 0x04034b50;
const CENTRAL_FILE_HEADER = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const UTF8_FLAG = 0x0800;
/** Valid DOS date 1980-01-01 (month 1, day 1) so strict Office readers never reject 0x0000. */
const DOS_DATE_1980_01_01 = 0x0021;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Package `entries` into a valid ZIP archive (STORE method 0, UTF-8 names). */
export function writeZipEntries(entries: readonly ZipWriteEntry[]): Uint8Array {
  const encoder = new TextEncoder();
  const encoded = entries.map((entry) => {
    const nameBytes = encoder.encode(entry.name);
    return { nameBytes, data: entry.data, crc: crc32(entry.data), offset: 0 };
  });

  let localTotal = 0;
  let centralTotal = 0;
  for (const entry of encoded) {
    entry.offset = localTotal;
    localTotal += 30 + entry.nameBytes.length + entry.data.length;
    centralTotal += 46 + entry.nameBytes.length;
  }

  const out = new Uint8Array(localTotal + centralTotal + 22);
  const view = new DataView(out.buffer);
  let at = 0;

  for (const entry of encoded) {
    view.setUint32(at, LOCAL_FILE_HEADER, true);
    view.setUint16(at + 4, 20, true); // version needed: 2.0
    view.setUint16(at + 6, UTF8_FLAG, true);
    view.setUint16(at + 8, 0, true); // method: store
    view.setUint16(at + 12, DOS_DATE_1980_01_01, true);
    view.setUint32(at + 14, entry.crc, true);
    view.setUint32(at + 18, entry.data.length, true);
    view.setUint32(at + 22, entry.data.length, true);
    view.setUint16(at + 26, entry.nameBytes.length, true);
    out.set(entry.nameBytes, at + 30);
    out.set(entry.data, at + 30 + entry.nameBytes.length);
    at += 30 + entry.nameBytes.length + entry.data.length;
  }

  const centralOffset = at;
  for (const entry of encoded) {
    view.setUint32(at, CENTRAL_FILE_HEADER, true);
    view.setUint16(at + 4, 20, true); // version made by
    view.setUint16(at + 6, 20, true); // version needed
    view.setUint16(at + 8, UTF8_FLAG, true);
    view.setUint16(at + 10, 0, true); // method: store
    view.setUint16(at + 14, DOS_DATE_1980_01_01, true);
    view.setUint32(at + 16, entry.crc, true);
    view.setUint32(at + 20, entry.data.length, true);
    view.setUint32(at + 24, entry.data.length, true);
    view.setUint16(at + 28, entry.nameBytes.length, true);
    view.setUint32(at + 42, entry.offset, true);
    out.set(entry.nameBytes, at + 46);
    at += 46 + entry.nameBytes.length;
  }

  view.setUint32(at, END_OF_CENTRAL_DIRECTORY, true);
  view.setUint16(at + 8, encoded.length, true);
  view.setUint16(at + 10, encoded.length, true);
  view.setUint32(at + 12, centralTotal, true);
  view.setUint32(at + 16, centralOffset, true);
  return out;
}
