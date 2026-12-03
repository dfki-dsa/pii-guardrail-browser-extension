import type { ReplacementInsertion, Segment, SegmentReplacement } from './types';

export interface SplitFilename {
  stem: string;
  /** With its dot, in the case it was written. `''` when the name has none. */
  extension: string;
}

/**
 * Split at the last dot. A leading dot is part of the stem (`.env`), and so is
 * a trailing one.
 */
export function splitFilename(name: string): SplitFilename {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return { stem: name, extension: '' };
  return { stem: name.slice(0, dot), extension: name.slice(dot) };
}

/**
 * The file name is data: `Jane_Doe_contract.txt` is uploaded along with its
 * contents. The stem is scanned as its own segment. Underscores are shown to
 * the detectors as spaces, one for one: an underscore is a word character, so
 * `Jane_Doe_2024` hides both the name and the word boundary a pattern needs,
 * and read with spaces it resolves to the same identity as `Jane Doe` inside
 * the file. Dots and hyphens are left alone; addresses and numbers need them.
 */
export function filenameSegment(name: string, index: number, record: number): Segment | null {
  const { stem } = splitFilename(name);
  if (stem.trim().length === 0) return null;

  const scanValue = stem.replace(/_/g, ' ');
  return {
    index,
    start: 0,
    end: stem.length,
    value: stem,
    ...(scanValue !== stem ? { scanValue } : {}),
    role: 'filename',
    valueKind: 'string',
    record,
  };
}

// Characters Windows refuses in a file name, which covers the stricter rules
// of the platforms a chat site may store the upload on.
const ILLEGAL_FILENAME_CHARS = /[/\\:*?"<>|\u0000-\u001f\u007f]/g;

/** Replace characters that cannot appear in a file name with an underscore. */
export function sanitizeFilenamePart(text: string): string {
  return text.replace(ILLEGAL_FILENAME_CHARS, '_');
}

function sanitizeInsertions(value: string, insertions: readonly ReplacementInsertion[]): string {
  const sorted = [...insertions].sort((a, b) => a.outStart - b.outStart);
  const parts: string[] = [];
  let cursor = 0;
  for (const insertion of sorted) {
    if (insertion.outStart < cursor || insertion.outEnd > value.length) continue;
    parts.push(
      value.slice(cursor, insertion.outStart),
      sanitizeFilenamePart(value.slice(insertion.outStart, insertion.outEnd)),
    );
    cursor = insertion.outEnd;
  }
  parts.push(value.slice(cursor));
  return parts.join('');
}

/**
 * The output file name: the replaced stem with the original extension. Only
 * the inserted replacements are sanitized when their positions are known, so
 * a name the user's system already accepted is otherwise left as it was. A
 * stem that would come out empty or as dots alone becomes `file`; falling back
 * to the original name would put back what the user approved replacing.
 */
export function rebuildFilename(originalName: string, replacement?: SegmentReplacement): string {
  if (!replacement) return originalName;

  const { stem, extension } = splitFilename(originalName);
  if (replacement.value === stem) return originalName;

  const nextStem = replacement.insertions
    ? sanitizeInsertions(replacement.value, replacement.insertions)
    : sanitizeFilenamePart(replacement.value);
  if (/^[\s.]*$/.test(nextStem)) return `file${extension}`;

  return `${nextStem}${extension}`;
}
