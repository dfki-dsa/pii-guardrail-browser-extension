/**
 * Privacy Guardrail — `.xlsx` to CSV or Markdown
 *
 * Phase 2a of ADR-0003. One visible sheet becomes a `.csv`; several become
 * a `.md` with one pipe table per sheet. Only cell values are read: no
 * formulas, no formatting, no comments, no hidden sheets.
 */

import { MAX_FILE_GUARD_BYTES } from './encoding';
import { markdownTable, officeText, refusesOfficeParts, zipFailure, type OfficeExtractResult } from './docx-extract';
import { forEachXmlToken } from './xml-text';
import { readZipEntries } from './zip-reader';

export const MAX_XLSX_ROWS = 50_000;
export const MAX_XLSX_COLS = 512;

const WORKBOOK = 'xl/workbook.xml';
const WORKBOOK_RELS = 'xl/_rels/workbook.xml.rels';
const SHARED_STRINGS = 'xl/sharedStrings.xml';
const WORKSHEET = /^xl\/worksheets\/[^/]+\.xml$/;
const XLSX_ESCAPE = /_x([0-9a-fA-F]{4})_/g;

interface Sheet {
  name: string;
  rows: string[][];
}

function isXmlTrue(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

/** Decode SpreadsheetML `_xHHHH_` escapes in one pass so `_x005F_x000A_` becomes `_x000A_`. */
function decodeXlsxEscapes(text: string): string {
  if (!text.includes('_x')) return text;
  return text.replace(XLSX_ESCAPE, (match, hex: string) => {
    const code = parseInt(hex, 16);
    return code > 0 && (code < 0xd800 || code > 0xdfff) ? String.fromCharCode(code) : match;
  });
}

/** The element name without its namespace prefix. */
function localName(name: string): string {
  return name.slice(name.indexOf(':') + 1);
}

/** `A` → 0, `B` → 1, `AA` → 26; null when `ref` has no column letters. */
function columnIndex(ref: string | undefined): number | null {
  if (!ref) return null;
  let index = 0;
  let i = 0;
  for (; i < ref.length; i++) {
    const code = ref.charCodeAt(i);
    if (code < 65 || code > 90) break;
    index = index * 26 + (code - 64);
  }
  return i === 0 ? null : index - 1;
}

/** `Id` → `Target` of the workbook's relationships. */
function parseRelationships(xml: string): Map<string, string> {
  const targets = new Map<string, string>();
  forEachXmlToken(xml, (token) => {
    if ((token.kind === 'open' || token.kind === 'self') && localName(token.name) === 'Relationship') {
      if (token.attrs.Id && token.attrs.Target) targets.set(token.attrs.Id, token.attrs.Target);
    }
  });
  return targets;
}

/** The visible sheets, in workbook order, with the package path of each. */
function parseWorkbook(xml: string, targets: Map<string, string>): Array<{ name: string; path: string }> {
  const sheets: Array<{ name: string; path: string }> = [];
  forEachXmlToken(xml, (token) => {
    if ((token.kind !== 'open' && token.kind !== 'self') || localName(token.name) !== 'sheet') return;
    const state = token.attrs.state;
    if (state === 'hidden' || state === 'veryHidden') return;
    const target = targets.get(token.attrs['r:id'] ?? '');
    if (!target) return;
    const relative = target.replace(/\\/g, '/').replace(/^\.\//, '');
    sheets.push({
      name: decodeXlsxEscapes(token.attrs.name ?? ''),
      path: relative.startsWith('/') ? relative.slice(1) : `xl/${relative}`,
    });
  });
  return sheets;
}

/** The shared string table: one entry per `<si>`, runs joined, phonetic guides skipped. */
function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  let current: string | null = null;
  let inText = false;
  let phoneticDepth = 0;
  forEachXmlToken(xml, (token) => {
    if (token.kind === 'text') {
      if (current !== null && inText && phoneticDepth === 0) current += token.text;
      return;
    }
    const name = localName(token.name);
    if (name === 'si') {
      if (token.kind === 'open') current = '';
      else if (token.kind === 'close' && current !== null) {
        strings.push(decodeXlsxEscapes(current));
        current = null;
      }
    } else if (name === 't') {
      inText = token.kind === 'open';
    } else if (name === 'rPh') {
      phoneticDepth += token.kind === 'open' ? 1 : token.kind === 'close' ? -1 : 0;
    }
  });
  return strings;
}

/** What a cell shows, by its `t` type: a shared string, a boolean, or the cached `<v>` text as it is. */
function cellText(type: string, value: string, shared: readonly string[]): string {
  if (type === 's') return value === '' ? '' : shared[Number(value)] ?? '';
  if (type === 'b') return value === '' ? '' : value === '1' ? 'TRUE' : 'FALSE';
  if (type === 'inlineStr' || type === 'str') return decodeXlsxEscapes(value);
  return value;
}

/** Parse a 1-based positive integer row attribute into a 0-based index, or null. */
function rowIndexFromAttr(attr: string | undefined): number | null {
  if (!attr || !/^\d+$/.test(attr)) return null;
  const parsed = Number(attr);
  return parsed >= 1 ? parsed - 1 : null;
}

/** The visible cell values of one worksheet, preserving omitted blank rows; `'oversized'` past the caps. */
function parseSheet(xml: string, shared: readonly string[], charBudget: number): string[][] | 'oversized' {
  const rows: string[][] = [];
  const hiddenCols = new Uint8Array(MAX_XLSX_COLS);
  const visibleColumn = (col: number): number => {
    let vis = 0;
    for (let i = 0; i < col; i++) if (hiddenCols[i] === 0) vis++;
    return vis;
  };

  let nextRow = 0;
  let row: string[] | null = null;
  let skipRow = false;
  let nextColumn = 0;
  let maxWidth = 0;
  let cell: { column: number; type: string } | null = null;
  let value = '';
  let inValue = false;
  let inText = false;
  let phoneticDepth = 0;
  let estChars = 0;
  let oversized = false;

  forEachXmlToken(xml, (token) => {
    if (oversized) return;
    if (token.kind === 'text') {
      if (cell && (inValue || (inText && phoneticDepth === 0))) value += token.text;
      return;
    }
    const name = localName(token.name);
    const opening = token.kind === 'open';
    switch (name) {
      case 'col': {
        if (token.kind === 'close' || !isXmlTrue(token.attrs.hidden)) return;
        const min = Number(token.attrs.min);
        const max = Number(token.attrs.max ?? token.attrs.min);
        if (Number.isInteger(min) && Number.isInteger(max) && min >= 1 && max >= min) {
          const end = Math.min(max - 1, MAX_XLSX_COLS - 1);
          for (let c = min - 1; c <= end; c++) hiddenCols[c] = 1;
        }
        return;
      }
      case 'row': {
        if (token.kind === 'close') {
          if (!skipRow && row) {
            while (row.length > 0 && row[row.length - 1] === '') row.pop();
            rows.push(row);
            estChars += 1;
            if (rows.length > MAX_XLSX_ROWS || estChars > charBudget || rows.length * Math.max(1, maxWidth) > charBudget) {
              oversized = true;
            }
          }
          row = null;
          skipRow = false;
          return;
        }
        const index = rowIndexFromAttr(token.attrs.r) ?? nextRow;
        if (index >= MAX_XLSX_ROWS) {
          oversized = true;
          return;
        }
        // Preserve blank rows SpreadsheetML omitted between written `<row>` elements.
        const omitted = Math.max(0, index - nextRow);
        if (
          rows.length + omitted + 1 > MAX_XLSX_ROWS ||
          estChars + omitted > charBudget ||
          (rows.length + omitted + 1) * Math.max(1, maxWidth) > charBudget
        ) {
          oversized = true;
          return;
        }
        for (let g = 0; g < omitted; g++) rows.push([]);
        estChars += omitted;
        nextRow = index + 1;
        nextColumn = 0;

        if (isXmlTrue(token.attrs.hidden)) {
          skipRow = true;
          row = null;
          return;
        }
        skipRow = false;
        if (opening) {
          row = [];
        } else {
          // A self-closing visible row has formatting and no cells; it still takes its place.
          rows.push([]);
          estChars += 1;
          if (rows.length > MAX_XLSX_ROWS || estChars > charBudget || rows.length * Math.max(1, maxWidth) > charBudget) {
            oversized = true;
          }
        }
        return;
      }
      case 'c': {
        if (skipRow) return;
        if (token.kind === 'close') {
          if (row && cell) {
            const text = cellText(cell.type, value, shared);
            if (text !== '') {
              const width = Math.max(maxWidth, cell.column + 1);
              estChars += text.length + 1;
              if (estChars > charBudget || (rows.length + 1) * width > charBudget) {
                oversized = true;
                return;
              }
              maxWidth = width;
              while (row.length < cell.column) row.push('');
              row[cell.column] = text;
            }
          }
          cell = null;
          return;
        }
        const column = columnIndex(token.attrs.r) ?? nextColumn;
        if (column >= MAX_XLSX_COLS) {
          oversized = true;
          return;
        }
        nextColumn = column + 1;
        if (opening && hiddenCols[column] === 0) {
          cell = { column: visibleColumn(column), type: token.attrs.t ?? '' };
          value = '';
        }
        return;
      }
      case 'v':
        inValue = opening;
        return;
      case 't':
        inText = opening;
        return;
      case 'rPh':
        phoneticDepth += opening ? 1 : token.kind === 'close' ? -1 : 0;
        return;
      default:
        return;
    }
  });

  if (oversized) return 'oversized';
  while (rows.length > 0 && rows[rows.length - 1].length === 0) rows.pop();
  return rows;
}

/** RFC 4180 CSV bounded to `limit` characters, or `null` if it would exceed it. */
function csvOf(rows: readonly string[][], limit = MAX_FILE_GUARD_BYTES): string | null {
  const width = Math.max(0, ...rows.map((row) => row.length));
  if (rows.length * Math.max(1, width) > limit) return null;
  const quote = (text: string): string => (/[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);
  const lines: string[] = [];
  let total = 0;
  for (const row of rows) {
    const line = Array.from({ length: width }, (_, i) => quote(row[i] ?? '')).join(',');
    total += line.length + (lines.length > 0 ? 1 : 0);
    if (total > limit) return null;
    lines.push(line);
  }
  return lines.join('\n');
}

export async function extractXlsx(bytes: Uint8Array): Promise<OfficeExtractResult> {
  const zip = await readZipEntries(
    bytes,
    (path) => path === WORKBOOK || path === WORKBOOK_RELS || path === SHARED_STRINGS || WORKSHEET.test(path),
  );
  if (!zip.ok) return zipFailure(zip.reason);
  if (refusesOfficeParts(zip.entryNames, 'xl/vbaproject.bin') || !zip.entries.has(WORKBOOK)) {
    return { ok: false, reason: 'invalid-office' };
  }

  const decoder = new TextDecoder();
  const part = (name: string): string => {
    const data = zip.entries.get(name);
    return data ? decoder.decode(data) : '';
  };
  const shared = parseSharedStrings(part(SHARED_STRINGS));
  const sheets: Sheet[] = [];
  let remaining = MAX_FILE_GUARD_BYTES;
  for (const { name, path } of parseWorkbook(part(WORKBOOK), parseRelationships(part(WORKBOOK_RELS)))) {
    if (!zip.entries.has(path)) continue;
    const rows = parseSheet(part(path), shared, remaining);
    if (rows === 'oversized') return { ok: false, reason: 'oversized' };
    if (rows.length > 0) {
      const width = Math.max(1, ...rows.map((r) => r.length));
      let cells = 0;
      for (const r of rows) for (const c of r) cells += c.length;
      remaining -= Math.max(cells, rows.length * width);
      if (remaining < 0) return { ok: false, reason: 'oversized' };
      sheets.push({ name, rows });
    }
  }

  if (sheets.length === 0) return { ok: false, reason: 'empty-office' };
  if (sheets.length === 1) {
    const csv = csvOf(sheets[0].rows, MAX_FILE_GUARD_BYTES);
    return csv === null ? { ok: false, reason: 'oversized' } : officeText('csv', csv);
  }

  const sections: string[] = [];
  let total = 0;
  for (const sheet of sheets) {
    const heading = `## ${sheet.name}\n\n`;
    const budget = MAX_FILE_GUARD_BYTES - total - heading.length - (sections.length > 0 ? 2 : 0);
    if (budget <= 0) return { ok: false, reason: 'oversized' };
    const table = markdownTable(sheet.rows, budget);
    if (table === null) return { ok: false, reason: 'oversized' };
    const section = `${heading}${table}`;
    total += section.length + (sections.length > 0 ? 2 : 0);
    if (total > MAX_FILE_GUARD_BYTES) return { ok: false, reason: 'oversized' };
    sections.push(section);
  }
  return officeText('md', sections.join('\n\n'));
}
