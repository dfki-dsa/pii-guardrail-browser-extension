import type {
  EquivalenceResult,
  FileFormat,
  ParsedDocument,
  RebuildResult,
  SegmentReplacement,
} from './types';

/**
 * One segment holding the whole text. Used for `.txt`, and for a `.csv` or
 * `.json` that could not be parsed as its format.
 */
export function parseWholeText(
  source: string,
  format: FileFormat,
  fallbackReason?: string,
): ParsedDocument {
  return {
    format,
    source,
    segments:
      source.length === 0
        ? []
        : [
            {
              index: 0,
              start: 0,
              end: source.length,
              value: source,
              role: 'value',
              valueKind: 'text',
              record: 0,
            },
          ],
    fallbackPlainText: fallbackReason !== undefined,
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
  };
}

/** The replacement for the single whole-text segment, if there is one. */
export function wholeTextReplacement(
  doc: ParsedDocument,
  replacements: readonly SegmentReplacement[],
): SegmentReplacement | undefined {
  if (doc.segments.length === 0) return undefined;
  return replacements.find((replacement) => replacement.segmentIndex === 0);
}

export function parseTxt(source: string): ParsedDocument {
  return parseWholeText(source, 'txt');
}

/** Line endings are part of the segment's value, so they come back as they were. */
export function rebuildWholeText(
  doc: ParsedDocument,
  replacements: readonly SegmentReplacement[],
): RebuildResult {
  const replacement = wholeTextReplacement(doc, replacements);
  return {
    text: replacement ? replacement.value : doc.source,
    typeChanged: [],
    formulaGuarded: [],
  };
}

/** Plain text has no structure to break. */
export function verifyWholeTextEquivalence(): EquivalenceResult {
  return { ok: true };
}
