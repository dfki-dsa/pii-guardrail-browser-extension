import { deflateRawSync } from 'node:zlib';

/**
 * Small, real ZIP and OOXML packages built by hand, so the reader is tested
 * against the bytes a document actually has and the hostile variants a
 * document should never have: a lying header, an encryption flag, a path that
 * climbs out. Entries are stored (method 0) unless asked to deflate, so the
 * jsdom tests, which have no `DecompressionStream`, can read them too.
 */

export interface ZipEntrySpec {
  name: string;
  data: string | Uint8Array;
  /** 0 stored (the default), 8 deflate; anything else is written as claimed and never compressed. */
  method?: number;
  /** General-purpose bit flags; bit 0 marks the entry encrypted. */
  flags?: number;
  /** What the headers claim, when it should differ from the truth. */
  claim?: { compressedSize?: number; uncompressedSize?: number };
  /** Bytes written in place of the (de)compressed data: a corrupted stream. */
  payload?: Uint8Array;
}

function u16(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff];
}

function u32(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff];
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

export function buildZip(entries: readonly ZipEntrySpec[]): Uint8Array {
  const encoder = new TextEncoder();
  const body: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let bodyLength = 0;

  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const raw = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data;
    const method = entry.method ?? 0;
    const payload = entry.payload ?? (method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw);
    const flags = entry.flags ?? 0;
    const compressedSize = entry.claim?.compressedSize ?? payload.length;
    const uncompressedSize = entry.claim?.uncompressedSize ?? raw.length;
    const sizes = [...u32(compressedSize), ...u32(uncompressedSize), ...u16(name.length), ...u16(0)];

    // Local file header, then the data. CRC is left at zero; the reader does not check it.
    const local = Uint8Array.from([
      ...u32(0x04034b50), ...u16(20), ...u16(flags), ...u16(method), ...u32(0), ...u32(0), ...sizes,
    ]);
    central.push(
      Uint8Array.from([
        ...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(flags), ...u16(method), ...u32(0), ...u32(0), ...sizes,
        ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(bodyLength),
      ]),
      name,
    );
    body.push(local, name, payload);
    bodyLength += local.length + name.length + payload.length;
  }

  const centralLength = central.reduce((total, chunk) => total + chunk.length, 0);
  const end = Uint8Array.from([
    ...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(entries.length), ...u16(entries.length),
    ...u32(centralLength), ...u32(bodyLength), ...u16(0),
  ]);
  return concat([...body, ...central, end]);
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const MC = 'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';

/** A WordprocessingML part: `<w:document>`, `<w:hdr>`, `<w:footnotes>`, ... */
export function wordPart(root: string, inner: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<${root} ${W} ${MC}>${inner}</${root}>`;
}

export function wordDocument(body: string): string {
  return wordPart('w:document', `<w:body>${body}</w:body>`);
}

/** An OOXML package holding the given parts, stored unless `method` says deflate. */
export function packageBytes(parts: Record<string, string>, method: 0 | 8 = 0): Uint8Array {
  return buildZip(Object.entries(parts).map(([name, data]) => ({ name, data, method })));
}

export interface SheetSpec {
  name: string;
  /** The `<sheetData>` contents. */
  rows: string;
  state?: 'hidden' | 'veryHidden';
  /** Where the sheet part lives; the default is `worksheets/sheetN.xml`. */
  target?: string;
}

const MAIN = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

/** A `.xlsx` package: workbook, relationships, shared strings and one part per sheet. */
export function xlsxBytes(
  sheets: readonly SheetSpec[],
  sharedStrings: readonly string[] = [],
  extraParts: Record<string, string> = {},
): Uint8Array {
  const parts: Record<string, string> = { ...extraParts };
  const sheetTags: string[] = [];
  const relTags: string[] = [];
  sheets.forEach((sheet, i) => {
    const id = `rId${i + 1}`;
    const target = sheet.target ?? `worksheets/sheet${i + 1}.xml`;
    const state = sheet.state ? ` state="${sheet.state}"` : '';
    sheetTags.push(`<sheet name="${sheet.name}" sheetId="${i + 1}"${state} r:id="${id}"/>`);
    relTags.push(`<Relationship Id="${id}" Type="worksheet" Target="${target}"/>`);
    const path = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
    parts[path] = `<worksheet ${MAIN}><sheetData>${sheet.rows}</sheetData></worksheet>`;
  });
  parts['xl/workbook.xml'] = `<workbook ${MAIN} ${R}><sheets>${sheetTags.join('')}</sheets></workbook>`;
  parts['xl/_rels/workbook.xml.rels'] = `<Relationships>${relTags.join('')}</Relationships>`;
  if (sharedStrings.length > 0) {
    parts['xl/sharedStrings.xml'] = `<sst ${MAIN}>${sharedStrings.map((s) => `<si>${s}</si>`).join('')}</sst>`;
  }
  return packageBytes(parts);
}
