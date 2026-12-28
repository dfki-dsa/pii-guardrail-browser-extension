/**
 * Privacy Guardrail — `.xlsx` to CSV or Markdown
 *
 * Phase 2a of ADR-0003. One visible sheet becomes a `.csv`; several become
 * a `.md` with one pipe table per sheet. Only cell values are read: no
 * formulas, no formatting, no comments, no hidden sheets.
 */

import { markdownTable, officeText, refusesOfficeParts, zipFailure, type OfficeExtractResult } from './docx-extract';
import { forEachXmlToken } from './xml-text';
import { readZipEntries } from './zip-reader';

export const MAX_XLSX_ROWS = 50_000;
export const MAX_XLSX_COLS = 512;

const WORKBOOK = 'xl/workbook.xml';
const WORKBOOK_RELS = 'xl/_rels/workbook.xml.rels';
const SHARED_STRINGS = 'xl/sharedStrings.xml';
const WORKSHEET = /^xl\/worksheets\/[^/]+\.xml$/;

interface Sheet {
  name: string;
  rows: string[][];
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
    sheets.push({ name: token.attrs.name ?? '', path: relative.startsWith('/') ? relative.slice(1) : `xl/${relative}` });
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
        strings.push(current);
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
  return value;
}

/** The cell values of one worksheet, trailing empty cells and rows dropped; `'oversized'` past the caps. */
function parseSheet(xml: string, shared: readonly string[]): string[][] | 'oversized' {
  const rows: string[][] = [];
  let row: string[] | null = null;
  let nextColumn = 0;
  let cell: { column: number; type: string } | null = null;
  let value = '';
  let inValue = false;
  let inText = false;
  let phoneticDepth = 0;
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
      case 'row': {
        if (opening) {
          row = [];
          nextColumn = 0;
          return;
        }
        // A self-closing row has formatting and no cells; it still takes its place.
        const done = token.kind === 'self' ? [] : row;
        if (done) {
          while (done.length > 0 && done[done.length - 1] === '') done.pop();
          rows.push(done);
          if (rows.length > MAX_XLSX_ROWS) oversized = true;
        }
        row = null;
        return;
      }
      case 'c': {
        if (token.kind === 'close') {
          if (row && cell) {
            const text = cellText(cell.type, value, shared);
            if (text !== '') {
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
        if (opening) {
          cell = { column, type: token.attrs.t ?? '' };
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

/** RFC 4180: comma-separated, LF line endings, quoted where a cell needs it. */
function csvOf(rows: readonly string[][]): string {
  const width = Math.max(0, ...rows.map((row) => row.length));
  const quote = (text: string): string => (/[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);
  return rows.map((row) => Array.from({ length: width }, (_, i) => quote(row[i] ?? '')).join(',')).join('\n');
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
  for (const { name, path } of parseWorkbook(part(WORKBOOK), parseRelationships(part(WORKBOOK_RELS)))) {
    if (!zip.entries.has(path)) continue;
    const rows = parseSheet(part(path), shared);
    if (rows === 'oversized') return { ok: false, reason: 'oversized' };
    if (rows.length > 0) sheets.push({ name, rows });
  }

  if (sheets.length === 0) return { ok: false, reason: 'empty-office' };
  if (sheets.length === 1) return officeText('csv', csvOf(sheets[0].rows));
  return officeText('md', sheets.map((sheet) => `## ${sheet.name}\n\n${markdownTable(sheet.rows)}`).join('\n\n'));
}
