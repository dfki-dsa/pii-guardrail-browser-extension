/**
 * Privacy Guardrail — `.docx` to Markdown
 *
 * Phase 2a of ADR-0003: the document is converted to text and the text is
 * reviewed. Nothing of the package itself is uploaded, so nothing can be
 * left behind in a part nobody looked at. Formatting, images and metadata
 * are not kept, and the UI says so.
 */

import { MAX_FILE_GUARD_BYTES } from './encoding';
import { forEachXmlToken } from './xml-text';
import { readZipEntries, type ZipFailureReason } from './zip-reader';

export type OfficeExtractResult =
  | {
      ok: true;
      format: 'md' | 'csv';
      text: string;
      extension: '.md' | '.csv';
      mimeType: 'text/markdown' | 'text/csv';
    }
  | { ok: false; reason: 'encrypted' | 'invalid-office' | 'empty-office' | 'oversized' };

const SIGNATURE_PREFIX = '_xmlsignatures/';

export function zipFailure(reason: ZipFailureReason): OfficeExtractResult {
  return { ok: false, reason: reason === 'invalid' ? 'invalid-office' : reason };
}

/** A package with macros or a digital signature is not converted. */
export function refusesOfficeParts(entryNames: readonly string[], macroPart: string): boolean {
  return entryNames.some((name) => {
    const lower = name.toLowerCase();
    return lower === macroPart || lower.startsWith(SIGNATURE_PREFIX);
  });
}

/** A Markdown pipe table, `''` when empty, or `null` if it would pass `limit`. */
export function markdownTable(rows: readonly string[][], limit = MAX_FILE_GUARD_BYTES): string | null {
  const width = Math.max(0, ...rows.map((row) => row.length));
  if (!rows.some((row) => row.some((cell) => cell.trim() !== ''))) return '';
  // Lower bound: each row writes at least `| ` + ` | ` per column + `|\n`.
  if ((rows.length + 1) * (width * 3 + 2) > limit) return null;
  const cell = (text: string): string => text.replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|').trim();
  const line = (row: readonly string[]): string =>
    `| ${Array.from({ length: width }, (_, i) => cell(row[i] ?? '')).join(' | ')} |`;

  const out: string[] = [];
  let total = 0;
  const push = (next: string): boolean => {
    total += next.length + (out.length > 0 ? 1 : 0);
    if (total > limit) return false;
    out.push(next);
    return true;
  };
  if (!push(line(rows[0])) || !push(`| ${Array(width).fill('---').join(' | ')} |`)) return null;
  for (let i = 1; i < rows.length; i++) {
    if (!push(line(rows[i]))) return null;
  }
  return out.join('\n');
}

/** The extracted text as a result, with the size cap of a reviewed file applied. */
export function officeText(format: 'md' | 'csv', text: string): OfficeExtractResult {
  if (text.trim() === '') return { ok: false, reason: 'empty-office' };
  const out = `${text}\n`;
  if (out.length > MAX_FILE_GUARD_BYTES || new TextEncoder().encode(out).length > MAX_FILE_GUARD_BYTES) {
    return { ok: false, reason: 'oversized' };
  }
  return format === 'md'
    ? { ok: true, format, text: out, extension: '.md', mimeType: 'text/markdown' }
    : { ok: true, format, text: out, extension: '.csv', mimeType: 'text/csv' };
}

const WORD_PART = /^word\/(document|footnotes|endnotes|comments|header\d*|footer\d*)\.xml$/;
const SEPARATOR_NOTE = /^(continuation)?[sS]eparator$/;

/** The blocks of one WordprocessingML part: paragraphs, headings and tables, in order; `'oversized'` past `limit`. */
function wordBlocks(xml: string, limit: number): string[] | 'oversized' {
  const blocks: string[] = [];
  let totalChars = 0;
  let oversized = false;
  let paragraph: string | null = null;
  let headingLevel = 0;
  let commentPrefix: string | null = null;
  let inRun = false;
  let runHidden = false;
  let runBuf = '';
  let textDepth = 0;
  let delDepth = 0;
  let fallbackDepth = 0;
  let instrDepth = 0;
  let separatorNote = false;
  let tableDepth = 0;
  let table: string[][] = [];
  let row: string[] | null = null;
  let cell: string | null = null;

  const append = (text: string): void => {
    if (inRun) {
      runBuf += text;
    } else {
      paragraph = (paragraph ?? '') + text;
    }
  };
  const pushBlock = (block: string): void => {
    totalChars += block.length + 2;
    if (totalChars > limit) oversized = true;
    else blocks.push(block);
  };
  /** The paragraph so far becomes a block, or joins the table cell it is in. */
  const flushParagraph = (): void => {
    const text = paragraph ?? '';
    paragraph = null;
    if (text.trim() === '') return;
    if (cell !== null) {
      cell = cell === '' ? text : `${cell} ${text}`;
      if (totalChars + cell.length > limit) oversized = true;
    } else {
      pushBlock(`${commentPrefix ?? ''}${headingLevel > 0 ? `${'#'.repeat(headingLevel)} ` : ''}${text}`);
      commentPrefix = null;
    }
  };

  forEachXmlToken(xml, (token) => {
    if (oversized) return;
    if (token.kind === 'text') {
      if (textDepth > 0 && delDepth === 0 && fallbackDepth === 0 && instrDepth === 0 && !separatorNote) {
        append(token.text);
      }
      return;
    }
    const opening = token.kind === 'open';
    const active = delDepth === 0 && fallbackDepth === 0 && instrDepth === 0 && !separatorNote;
    switch (token.name) {
      case 'w:p':
        if (fallbackDepth > 0) return;
        if (opening) {
          flushParagraph();
          paragraph = '';
          headingLevel = 0;
        } else if (token.kind === 'close') {
          flushParagraph();
        }
        return;
      case 'w:r':
        if (opening) {
          inRun = true;
          runHidden = false;
          runBuf = '';
        } else if (token.kind === 'close') {
          if (!runHidden && runBuf) paragraph = (paragraph ?? '') + runBuf;
          inRun = false;
          runHidden = false;
          runBuf = '';
        }
        return;
      case 'w:vanish':
      case 'w:specVanish':
        if (inRun && token.kind !== 'close') {
          const val = token.attrs['w:val']?.toLowerCase();
          if (val !== '0' && val !== 'false' && val !== 'off') runHidden = true;
        }
        return;
      case 'w:pStyle': {
        if (token.kind === 'close' || !active) return;
        const match = /^Heading([1-6])$/i.exec(token.attrs['w:val'] ?? '');
        if (match) headingLevel = Number(match[1]);
        return;
      }
      case 'w:t':
        textDepth += opening ? 1 : token.kind === 'close' ? -1 : 0;
        return;
      case 'w:tab':
        if (active) append(cell !== null ? ' ' : '\t');
        return;
      case 'w:br':
      case 'w:cr':
        if (active) append(cell !== null ? ' ' : '\n');
        return;
      case 'w:del':
        delDepth += opening ? 1 : token.kind === 'close' ? -1 : 0;
        return;
      case 'mc:Fallback':
        fallbackDepth += opening ? 1 : token.kind === 'close' ? -1 : 0;
        return;
      case 'w:instrText':
        instrDepth += opening ? 1 : token.kind === 'close' ? -1 : 0;
        return;
      case 'w:tbl':
        if (fallbackDepth > 0) return;
        if (opening) {
          if (tableDepth === 0) table = [];
          tableDepth++;
        } else if (token.kind === 'close') {
          tableDepth--;
          if (tableDepth === 0) {
            const rendered = markdownTable(table, Math.max(0, limit - totalChars));
            if (rendered === null) oversized = true;
            else if (rendered) pushBlock(rendered);
          }
        }
        return;
      case 'w:tr':
        // Only the outer table has rows and cells; a nested table's text flows into the cell it sits in.
        if (fallbackDepth > 0 || tableDepth !== 1) return;
        if (opening) row = [];
        else if (token.kind === 'close' && row) {
          table.push(row);
          row = null;
        }
        return;
      case 'w:tc':
        if (fallbackDepth > 0 || tableDepth !== 1) return;
        if (opening) cell = '';
        else if (token.kind === 'close' && row && cell !== null) {
          flushParagraph();
          row.push(cell);
          cell = null;
        }
        return;
      case 'w:footnote':
      case 'w:endnote':
        separatorNote = opening && SEPARATOR_NOTE.test(token.attrs['w:type'] ?? '');
        return;
      case 'w:comment':
        if (opening) {
          const author = token.attrs['w:author'];
          commentPrefix = author ? `Comment (${author}): ` : 'Comment: ';
        }
        return;
      default:
        return;
    }
  });
  if (oversized) return 'oversized';
  flushParagraph();
  return oversized ? 'oversized' : blocks;
}

export async function extractDocx(bytes: Uint8Array): Promise<OfficeExtractResult> {
  const zip = await readZipEntries(bytes, (path) => WORD_PART.test(path));
  if (!zip.ok) return zipFailure(zip.reason);
  if (refusesOfficeParts(zip.entryNames, 'word/vbaproject.bin') || !zip.entries.has('word/document.xml')) {
    return { ok: false, reason: 'invalid-office' };
  }

  const parts = (prefix: string): string[] =>
    [...zip.entries.keys()].filter((name) => name.startsWith(`word/${prefix}`)).sort();
  const order = [
    ...parts('header'),
    'word/document.xml',
    'word/footnotes.xml',
    'word/endnotes.xml',
    'word/comments.xml',
    ...parts('footer'),
  ];

  const decoder = new TextDecoder();
  const blocks: string[] = [];
  let remaining = MAX_FILE_GUARD_BYTES;
  for (const name of order) {
    const part = zip.entries.get(name);
    if (!part) continue;
    const partBlocks = wordBlocks(decoder.decode(part), remaining);
    if (partBlocks === 'oversized') return { ok: false, reason: 'oversized' };
    for (const block of partBlocks) {
      remaining -= block.length + 2;
      if (remaining < 0) return { ok: false, reason: 'oversized' };
      blocks.push(block);
    }
  }
  return officeText('md', blocks.join('\n\n'));
}
