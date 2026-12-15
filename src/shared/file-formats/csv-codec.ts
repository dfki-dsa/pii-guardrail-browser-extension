import { parseWholeText, rebuildWholeText } from './txt-codec';
import type {
  EquivalenceResult,
  ParsedDocument,
  RebuildOptions,
  RebuildResult,
  Segment,
  SegmentReplacement,
} from './types';

export const CSV_DELIMITER_CANDIDATES: readonly string[] = [',', ';', '\t', '|'];

/** Records read per candidate when sniffing the delimiter and the header. */
const SNIFF_RECORDS = 100;
const HEADER_SAMPLE_RECORDS = 50;

interface RawCell {
  /** Range of the encoded cell in the source, quotes included, delimiter excluded. */
  start: number;
  end: number;
  value: string;
  quoted: boolean;
}

interface RecordsParse {
  rows: RawCell[][];
  error?: string;
}

/**
 * Iterative RFC 4180 reader. Quoted cells may hold the delimiter, doubled
 * quotes and line breaks; records end at CRLF, LF or CR; rows may be ragged.
 * A quote inside an unquoted cell is taken literally. Two things are errors,
 * because a cell that cannot be delimited cannot be rewritten safely: a quoted
 * cell that never closes, and text between a closing quote and the next
 * delimiter.
 */
function parseRecords(source: string, delimiter: string, maxRecords = Infinity): RecordsParse {
  const rows: RawCell[][] = [];
  const length = source.length;
  const delimiterCode = delimiter.charCodeAt(0);
  let row: RawCell[] = [];
  let i = 0;

  while (i < length && rows.length < maxRecords) {
    const cellStart = i;

    if (source.charCodeAt(i) === 0x22 /* " */) {
      let search = i + 1;
      let closing = -1;
      let doubled = false;
      for (;;) {
        const quote = source.indexOf('"', search);
        if (quote === -1) break;
        if (source.charCodeAt(quote + 1) === 0x22) {
          doubled = true;
          search = quote + 2;
          continue;
        }
        closing = quote;
        break;
      }
      if (closing === -1) {
        return { rows, error: 'a quoted cell is never closed' };
      }

      const inner = source.slice(cellStart + 1, closing);
      i = closing + 1;
      if (i < length) {
        const after = source.charCodeAt(i);
        if (after !== delimiterCode && after !== 0x0a && after !== 0x0d) {
          return { rows, error: 'text follows a closing quote' };
        }
      }
      row.push({
        start: cellStart,
        end: i,
        value: doubled ? inner.replace(/""/g, '"') : inner,
        quoted: true,
      });
    } else {
      while (i < length) {
        const code = source.charCodeAt(i);
        if (code === delimiterCode || code === 0x0a || code === 0x0d) break;
        i++;
      }
      row.push({ start: cellStart, end: i, value: source.slice(cellStart, i), quoted: false });
    }

    if (i >= length) break;

    if (source.charCodeAt(i) === delimiterCode) {
      i++;
      // A delimiter at the very end of the file is followed by one empty cell.
      if (i >= length) row.push({ start: length, end: length, value: '', quoted: false });
      continue;
    }

    i += source.charCodeAt(i) === 0x0d && source.charCodeAt(i + 1) === 0x0a ? 2 : 1;
    rows.push(row);
    row = [];
  }

  if (row.length > 0) rows.push(row);
  return { rows };
}

function isBlankRow(row: RawCell[]): boolean {
  return row.length === 1 && row[0].value === '' && !row[0].quoted;
}

/**
 * Pick the delimiter whose column count is most consistent across the first
 * records. Returns null when the file cannot be delimited.
 */
export function sniffCsvDelimiter(source: string): string | null {
  let best: { delimiter: string; consistency: number; columns: number } | null = null;
  let sawError = false;

  for (const delimiter of CSV_DELIMITER_CANDIDATES) {
    const { rows, error } = parseRecords(source, delimiter, SNIFF_RECORDS);
    if (error) {
      sawError = true;
      continue;
    }

    const counts = new Map<number, number>();
    let total = 0;
    for (const row of rows) {
      if (isBlankRow(row)) continue;
      counts.set(row.length, (counts.get(row.length) ?? 0) + 1);
      total++;
    }
    if (total === 0) continue;

    let columns = 0;
    let frequency = 0;
    for (const [count, seen] of counts) {
      if (seen > frequency || (seen === frequency && count > columns)) {
        columns = count;
        frequency = seen;
      }
    }
    if (columns < 2) continue;

    const consistency = frequency / total;
    if (
      !best ||
      consistency > best.consistency ||
      (consistency === best.consistency && columns > best.columns)
    ) {
      best = { delimiter, consistency, columns };
    }
  }

  if (best) return best.delimiter;

  // No candidate splits the file into columns. If every candidate read it
  // cleanly it is a one-column file. If one of them tripped over the quoting,
  // the file is more likely a broken table than a list, and reading it with
  // whichever delimiter happens not to appear would hide that.
  return sawError ? null : CSV_DELIMITER_CANDIDATES[0];
}

const HEADER_LABEL = /^[\p{L}_][\p{L}\p{N} _\-./#()%]*$/u;
const DATA_SHAPED = /[\d@]/;

/**
 * Judge whether the first record is a header row. Conservative on purpose: a
 * header cell found only by NER and shaped like an identifier is left
 * unselected in review, so calling a data row a header risks a leak. The first
 * record counts as a header only when its cells all look like labels and some
 * column below it holds mostly digits or addresses where the label has none.
 */
function detectHeader(rows: RawCell[][]): boolean {
  if (rows.length < 2) return false;

  const header = rows[0];
  const seen = new Set<string>();
  for (const cell of header) {
    const label = cell.value.trim();
    if (label.length === 0 || label.length > 64) return false;
    if (!HEADER_LABEL.test(label) || DATA_SHAPED.test(label)) return false;
    const key = label.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
  }

  const sample = rows.slice(1, 1 + HEADER_SAMPLE_RECORDS);
  for (let column = 0; column < header.length; column++) {
    let filled = 0;
    let dataShaped = 0;
    for (const row of sample) {
      const value = row[column]?.value.trim();
      if (!value) continue;
      filled++;
      if (DATA_SHAPED.test(value)) dataShaped++;
    }
    if (filled > 0 && dataShaped * 2 > filled) return true;
  }
  return false;
}

/**
 * One segment per cell. A file no candidate delimiter can delimit is returned
 * as a single block of text, flagged `fallbackPlainText`.
 */
export function parseCsv(source: string): ParsedDocument {
  const delimiter = sniffCsvDelimiter(source);
  if (delimiter === null) {
    return parseWholeText(source, 'csv', 'The file could not be read as delimited text.');
  }

  const { rows, error } = parseRecords(source, delimiter);
  if (error) {
    return parseWholeText(source, 'csv', `The file could not be read as delimited text: ${error}.`);
  }

  const hasHeader = detectHeader(rows);
  const segments: Segment[] = [];
  for (let record = 0; record < rows.length; record++) {
    const row = rows[record];
    for (let column = 0; column < row.length; column++) {
      const cell = row[column];
      segments.push({
        index: segments.length,
        start: cell.start,
        end: cell.end,
        value: cell.value,
        role: hasHeader && record === 0 ? 'header' : 'value',
        valueKind: 'string',
        record,
        quoted: cell.quoted,
        column,
      });
    }
  }

  return { format: 'csv', source, segments, fallbackPlainText: false, delimiter, hasHeader };
}

const FORMULA_TRIGGER = /^\s*[=+\-@\t\r]/;

/** Whether a spreadsheet may evaluate a cell with this value as a formula. */
export function startsWithFormulaTrigger(value: string): boolean {
  return FORMULA_TRIGGER.test(value);
}

/**
 * A replacement must not turn an inert cell into a formula. If the original
 * cell did not start with a trigger and the new value does (a synthetic phone
 * number starting with `+`, say), it is prefixed with an apostrophe, which
 * spreadsheets read as "text follows".
 */
function guardFormula(original: string, next: string): { value: string; guarded: boolean } {
  if (startsWithFormulaTrigger(original) || !startsWithFormulaTrigger(next)) {
    return { value: next, guarded: false };
  }
  return { value: `'${next}`, guarded: true };
}

function encodeCell(value: string, wasQuoted: boolean, delimiter: string): string {
  const mustQuote =
    wasQuoted ||
    value.includes(delimiter) ||
    value.includes('"') ||
    value.includes('\n') ||
    value.includes('\r');
  return mustQuote ? `"${value.replace(/"/g, '""')}"` : value;
}

/** The value each changed cell will decode to, formula guard applied unless it is off. */
function finalCellValues(
  doc: ParsedDocument,
  replacements: readonly SegmentReplacement[],
  options: RebuildOptions = {},
): { values: Map<number, string>; guarded: number[] } {
  const guard = options.guardFormulas !== false;
  const values = new Map<number, string>();
  const guarded: number[] = [];
  for (const replacement of replacements) {
    const segment = doc.segments[replacement.segmentIndex];
    if (!segment || replacement.value === segment.value) continue;
    const result = guard
      ? guardFormula(segment.value, replacement.value)
      : { value: replacement.value, guarded: false };
    values.set(segment.index, result.value);
    if (result.guarded) guarded.push(segment.index);
  }
  return { values, guarded };
}

/**
 * Splice each changed cell into its range. Everything else — delimiters, line
 * endings, the quoting of untouched cells — is copied from the source.
 */
export function rebuildCsv(
  doc: ParsedDocument,
  replacements: readonly SegmentReplacement[],
  options: RebuildOptions = {},
): RebuildResult {
  if (doc.fallbackPlainText) return rebuildWholeText(doc, replacements);

  const delimiter = doc.delimiter ?? ',';
  const { values, guarded } = finalCellValues(doc, replacements, options);
  const changed = [...values.keys()].sort((a, b) => a - b);
  const parts: string[] = [];
  let cursor = 0;

  for (const index of changed) {
    const segment = doc.segments[index];
    parts.push(
      doc.source.slice(cursor, segment.start),
      encodeCell(values.get(index)!, segment.quoted === true, delimiter),
    );
    cursor = segment.end;
  }
  parts.push(doc.source.slice(cursor));

  return { text: parts.join(''), typeChanged: [], formulaGuarded: guarded };
}

/**
 * Parse the output again and require the same shape: the same number of
 * records, the same number of cells in each, and every cell decoding to the
 * value it was meant to have.
 */
export function verifyCsvEquivalence(
  doc: ParsedDocument,
  output: string,
  replacements: readonly SegmentReplacement[] = [],
  options: RebuildOptions = {},
): EquivalenceResult {
  if (doc.fallbackPlainText) return { ok: true };

  const { rows, error } = parseRecords(output, doc.delimiter ?? ',');
  if (error) return { ok: false, reason: `The rewritten file is not valid delimited text: ${error}.` };

  const { values } = finalCellValues(doc, replacements, options);
  let at = 0;
  for (let record = 0; record < rows.length; record++) {
    for (let column = 0; column < rows[record].length; column++) {
      const segment = doc.segments[at];
      if (!segment || segment.record !== record || segment.column !== column) {
        return {
          ok: false,
          reason: `Row ${record + 1} of the rewritten file has a different number of columns.`,
        };
      }
      const expected = values.get(segment.index) ?? segment.value;
      if (rows[record][column].value !== expected) {
        return {
          ok: false,
          reason: `Row ${record + 1}, column ${column + 1} of the rewritten file does not read back as written.`,
        };
      }
      at++;
    }
  }

  if (at !== doc.segments.length) {
    return { ok: false, reason: 'The rewritten file has a different number of rows or columns.' };
  }
  return { ok: true };
}
