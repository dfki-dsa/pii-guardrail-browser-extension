import type { ProjectionSpan, Segment, SegmentSpan } from './types';

/**
 * Separators between segments in the text sent for detection.
 *
 * Whitespace alone must not separate two segments. NER joins same-type tokens
 * across a short gap of spaces, tabs and `._@:/+-`, and the pattern
 * recognizers accept one whitespace character, `-` or `.` between digit
 * groups — so three numeric cells separated by tabs, or a column of numbers
 * separated by newlines, can come back as one phone or card number. Each of
 * the two separators below therefore holds a vertical bar, which is in neither
 * set. `tests/shared/file-formats/projection.test.ts` pins that against
 * `JOINABLE_GAP_PATTERN` and the recognizer patterns.
 */
export const CELL_SEPARATOR = ' | ';
export const RECORD_SEPARATOR = ' |\n';

/**
 * Between a JSON key and its scalar value, so the detectors read `name: Jane`
 * with the key as context. A colon and a space are joinable for NER, which is
 * accepted: a span that crosses from key to value is cut at this separator
 * when it is mapped back, and each part judged by its own role. No pattern
 * recognizer accepts a colon between digit groups.
 */
export const KEY_VALUE_SEPARATOR = ': ';

/** Where one segment's value sits in the projection. */
export interface ProjectionPiece {
  /** Position of the segment in the array the projection was built from. */
  segmentIndex: number;
  start: number;
  end: number;
}

export interface Projection {
  text: string;
  /** In projection order, which is segment order. Empty segments have no piece. */
  pieces: ProjectionPiece[];
}

/**
 * Join the segments' values in document order. Segments of one record are
 * joined as cells are; a record ends with a bar and a newline.
 */
export function buildProjection(segments: readonly Segment[]): Projection {
  const parts: string[] = [];
  const pieces: ProjectionPiece[] = [];
  let length = 0;
  let previous: Segment | null = null;
  let previousIndex = -1;

  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    const text = segment.scanValue ?? segment.value;
    if (text.length === 0) continue;

    if (previous) {
      const separator =
        previous.joinNext && previousIndex === index - 1
          ? KEY_VALUE_SEPARATOR
          : previous.record === segment.record
            ? CELL_SEPARATOR
            : RECORD_SEPARATOR;
      parts.push(separator);
      length += separator.length;
    }

    parts.push(text);
    pieces.push({ segmentIndex: index, start: length, end: length + text.length });
    length += text.length;
    previous = segment;
    previousIndex = index;
  }

  return { text: parts.join(''), pieces };
}

const IDENTIFIER_SHAPED = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * Whether review ticks a span before the user has looked.
 *
 * A JSON key or CSV header found only by NER, in a segment shaped like an
 * identifier (`grant`, `chase`, `customer_name`), is schema more often than it
 * is a person: replacing it renames the property and breaks whatever reads the
 * file, while the output still parses. Those are left for the user to opt in.
 * A pattern hit on a key (a map keyed by e-mail address) and anything in a key
 * that is not identifier-shaped (`"Jane Doe"`) stay selected.
 */
export function isSelectedByDefault(
  segment: Pick<Segment, 'role' | 'value'>,
  source: ProjectionSpan['source'],
): boolean {
  if (segment.role !== 'key' && segment.role !== 'header') return true;
  if (source !== 'ner') return true;
  return !IDENTIFIER_SHAPED.test(segment.value.trim());
}

function firstPieceEndingAfter(pieces: readonly ProjectionPiece[], index: number): number {
  let low = 0;
  let high = pieces.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (pieces[mid].end > index) high = mid;
    else low = mid + 1;
  }
  return low;
}

/**
 * Map projection spans back to the segments they fall in.
 *
 * 1. A span that covers only separator characters is dropped.
 * 2. A span inside one segment maps to it.
 * 3. A span that crosses a separator is cut at the separators and every part
 *    kept, marked `splitAcrossSegments`. The usual cause is a real entity laid
 *    out across cells — a first-name column beside a surname column — and the
 *    mark is what lets the user deselect the `2026` that came along with it.
 */
export function mapSpansToSegments(
  projection: Projection,
  segments: readonly Segment[],
  spans: readonly ProjectionSpan[],
): SegmentSpan[] {
  const { pieces, text } = projection;
  const mapped: SegmentSpan[] = [];

  for (const span of spans) {
    const parts: Array<{ piece: ProjectionPiece; start: number; end: number }> = [];
    for (let at = firstPieceEndingAfter(pieces, span.startChar); at < pieces.length; at++) {
      const piece = pieces[at];
      if (piece.start >= span.endChar) break;
      const start = Math.max(span.startChar, piece.start);
      const end = Math.min(span.endChar, piece.end);
      if (end > start) parts.push({ piece, start, end });
    }

    const split = parts.length > 1;
    for (const part of parts) {
      let { start, end } = part;
      if (split) {
        // Whitespace next to a cut belongs to neither half of the entity.
        while (start < end && /\s/.test(text.charAt(start))) start++;
        while (end > start && /\s/.test(text.charAt(end - 1))) end--;
        if (end === start) continue;
      }

      const segment = segments[part.piece.segmentIndex];
      mapped.push({
        segmentIndex: part.piece.segmentIndex,
        startChar: start - part.piece.start,
        endChar: end - part.piece.start,
        text: text.slice(start, end),
        entity_type: span.entity_type,
        score: span.score,
        source: span.source,
        role: segment.role,
        ...(segment.valueKind ? { valueKind: segment.valueKind } : {}),
        ...(split ? { splitAcrossSegments: true } : {}),
        ...(span.nerRawLabel ? { nerRawLabel: span.nerRawLabel } : {}),
        selectedByDefault: isSelectedByDefault(segment, span.source),
      });
    }
  }

  return mapped;
}
