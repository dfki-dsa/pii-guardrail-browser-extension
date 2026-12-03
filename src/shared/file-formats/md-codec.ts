import { findCodeRegions } from '../code-region-finder';
import { parseWholeText, wholeTextReplacement } from './txt-codec';
import type { ParsedDocument, RebuildResult, SegmentReplacement } from './types';

/** A typed placeholder exactly as the vault and the EntityMap emit it. */
const BRACKETED_PLACEHOLDER = /^\[[A-Z_]+_\d+\]$/;

/**
 * What may stand between the start of a line and a link reference definition:
 * indentation, block quote markers, list markers. Deliberately loose. An
 * escape that was not needed renders as the bare colon.
 */
const LINE_PREFIX = /^[\s>\-+*\d.)]*$/;
const LINE_PREFIX_LOOKBACK = 64;

export interface CodeRange {
  start: number;
  end: number;
}

/** Markdown is read by the model as text, so it is scanned as text. */
export function parseMd(source: string): ParsedDocument {
  return parseWholeText(source, 'md');
}

function mergeRanges(ranges: CodeRange[]): CodeRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: CodeRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push({ start: range.start, end: range.end });
    }
  }
  return merged;
}

/** Whether `index` lies inside one of `sortedRanges` (sorted, non-overlapping). */
export function isInRanges(sortedRanges: readonly CodeRange[], index: number): boolean {
  let low = 0;
  let high = sortedRanges.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const range = sortedRanges[mid];
    if (index < range.start) high = mid - 1;
    else if (index >= range.end) low = mid + 1;
    else return true;
  }
  return false;
}

const BLANK_LINE = /\n[ \t]*\r?\n/g;

/**
 * Inline code spans outside `blocks`: a run of n backticks closed by the next
 * run of exactly n in the same paragraph (CommonMark 6.1).
 */
function findInlineCodeRanges(text: string, blocks: readonly CodeRange[]): CodeRange[] {
  const ranges: CodeRange[] = [];
  let blockIndex = 0;
  let paragraphEnd = -1;
  // Run length -> the paragraph end already searched without finding a closer.
  let noCloser = new Map<number, number>();
  let i = 0;

  while (i < text.length) {
    while (blockIndex < blocks.length && blocks[blockIndex].end <= i) blockIndex++;
    const block = blocks[blockIndex];
    if (block && i >= block.start) {
      i = block.end;
      continue;
    }

    const char = text.charCodeAt(i);
    if (char === 0x5c /* \ */) {
      i += 2;
      continue;
    }
    if (char !== 0x60 /* ` */) {
      i++;
      continue;
    }

    let runEnd = i;
    while (runEnd < text.length && text.charCodeAt(runEnd) === 0x60) runEnd++;
    const runLength = runEnd - i;

    if (i >= paragraphEnd) {
      BLANK_LINE.lastIndex = i;
      const blank = BLANK_LINE.exec(text);
      paragraphEnd = blank ? blank.index : text.length;
      noCloser = new Map();
    }
    const limit = block ? Math.min(paragraphEnd, block.start) : paragraphEnd;

    if (noCloser.get(runLength) === limit) {
      i = runEnd;
      continue;
    }

    let closeEnd = -1;
    let j = runEnd;
    while (j < limit) {
      if (text.charCodeAt(j) !== 0x60) {
        j++;
        continue;
      }
      let k = j;
      while (k < limit && text.charCodeAt(k) === 0x60) k++;
      if (k - j === runLength) {
        closeEnd = k;
        break;
      }
      j = k;
    }

    if (closeEnd === -1) {
      noCloser.set(runLength, limit);
      i = runEnd;
    } else {
      ranges.push({ start: i, end: closeEnd });
      i = closeEnd;
    }
  }

  return ranges;
}

/**
 * Every range of `text` where a backslash is literal and no link can form:
 * fenced blocks, HTML `<code>` / `<pre>`, and inline code spans. Sorted and
 * non-overlapping. Indented code blocks are not recognised.
 */
export function findMarkdownCodeRanges(text: string): CodeRange[] {
  const blocks = mergeRanges(findCodeRegions(text));
  return mergeRanges([...blocks, ...findInlineCodeRanges(text, blocks)]);
}

function startsLine(value: string, at: number): boolean {
  const from = Math.max(0, at - LINE_PREFIX_LOOKBACK);
  const before = value.slice(from, at);
  const lineBreak = Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\r'));
  if (lineBreak === -1 && from > 0) return false;
  return LINE_PREFIX.test(before.slice(lineBreak + 1));
}

/**
 * Identity, plus one backslash where an inserted placeholder would otherwise
 * become link syntax:
 *
 *   `[PERSON_1](PM)`   inline link         -> `[PERSON_1]\(PM)`
 *   `[PERSON_1][x]`    reference link      -> `[PERSON_1]\[x]`
 *   `[PERSON_1]: …`    link definition     -> `[PERSON_1]\: …`   (at a line start)
 *
 * The token itself is never altered, so a verbatim echo still matches the
 * exact-token scan. Nothing is added inside code, for a synthetic value, or
 * where the next character is anything else — which is why a name inside
 * existing link text (`[Jane Doe](url)` -> `[[PERSON_1]](url)`) is untouched.
 */
export function rebuildMd(
  doc: ParsedDocument,
  replacements: readonly SegmentReplacement[],
): RebuildResult {
  const replacement = wholeTextReplacement(doc, replacements);
  if (!replacement) return { text: doc.source, typeChanged: [], formulaGuarded: [] };

  const value = replacement.value;
  const insertions = [...(replacement.insertions ?? [])]
    .filter((insertion) => BRACKETED_PLACEHOLDER.test(insertion.replacement))
    .sort((a, b) => a.outStart - b.outStart);
  if (insertions.length === 0) return { text: value, typeChanged: [], formulaGuarded: [] };

  const codeRanges = findMarkdownCodeRanges(doc.source);
  const parts: string[] = [];
  let cursor = 0;

  for (const insertion of insertions) {
    if (insertion.outEnd < cursor || insertion.outEnd > value.length) continue;
    if (isInRanges(codeRanges, insertion.sourceStart)) continue;

    const next = value.charAt(insertion.outEnd);
    const formsLink =
      next === '(' || next === '[' || (next === ':' && startsLine(value, insertion.outStart));
    if (!formsLink) continue;

    parts.push(value.slice(cursor, insertion.outEnd), '\\');
    cursor = insertion.outEnd;
  }

  parts.push(value.slice(cursor));
  return { text: parts.join(''), typeChanged: [], formulaGuarded: [] };
}
