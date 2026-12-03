import { groupForEntity } from '../category-groups';
import { findCodeRegions } from '../code-region-finder';
import type { PiiSpan, Settings } from '../message-types';
import { matchPattern } from '../pattern-matcher';
import { resolveThreshold } from '../sensitivity-resolver';
import { byteOffsetsToStringIndices } from '../text-offsets';
import { isInRanges, type CodeRange } from './md-codec';
import { buildProjection, mapSpansToSegments, type Projection } from './projection';
import type { FileFormat, ProjectionSpan, Segment, SegmentSpan } from './types';

/**
 * Largest window sent in one detection request, in UTF-16 code units of
 * projection text. Small windows are what bound the per-window filtering and
 * offset conversion, and keep each request short.
 */
export const DEFAULT_MAX_WINDOW_CHARS = 16_384;

/** Smallest overlap between two windows cut inside running text. */
export const MIN_WINDOW_OVERLAP_CHARS = 256;

/** What one detection request answered, as the file flow needs it. */
export interface WindowDetection {
  /** Spans in UTF-8 byte offsets of the window text, as the pipeline returns them. */
  spans: PiiSpan[];
  /** Detection failed. `spans` being empty then means nothing was scanned. */
  error?: string;
  /** An external NER provider ran for this window and answered. */
  nerParticipated?: boolean;
  /** The request was cancelled. */
  canceled?: boolean;
}

/** Detect PII in one window of text. One call is one `DETECT_PII` request. */
export type DetectPiiFn = (text: string, signal?: AbortSignal) => Promise<WindowDetection>;

export type ScanSettings = Pick<
  Settings,
  | 'groupsEnabled'
  | 'allowlist'
  | 'blocklist'
  | 'skipCodeBlocks'
  | 'minConfidence'
  | 'sensitivityMode'
  | 'groupThresholds'
>;

export interface ScanProgress {
  completedWindows: number;
  totalWindows: number;
}

export interface ScanDocumentInput {
  /**
   * Every segment to scan, in projection order. `SegmentSpan.segmentIndex` in
   * the result is a position in this array.
   */
  segments: readonly Segment[];
  format: FileFormat;
}

export interface ScanDocumentOptions {
  detect: DetectPiiFn;
  settings: ScanSettings;
  adaptiveThresholds?: Record<string, number>;
  signal?: AbortSignal;
  onProgress?: (progress: ScanProgress) => void;
  maxWindowChars?: number;
}

export type ScanDocumentResult =
  | {
      status: 'ok';
      spans: SegmentSpan[];
      /**
       * True only when NER took part in every window. False means names,
       * places and addresses were not checked in at least part of the file.
       */
      nerParticipated: boolean;
      windowCount: number;
    }
  /** A window failed. Nothing found so far may be used: the file was not fully scanned. */
  | { status: 'error'; error: string; windowIndex: number; windowCount: number }
  | { status: 'canceled' };

export interface ScanWindow {
  start: number;
  end: number;
  /**
   * Set where this window was cut inside running text and overlaps the next:
   * a span starting at or after this index is left to the next window, which
   * sees all of it.
   */
  ownedUntil: number;
  /**
   * Set where the previous window was cut inside running text: a span that
   * starts before `ownedFrom` and ends by `previousCut` is left to the
   * previous window, which saw all of it.
   */
  ownedFrom: number;
  previousCut: number;
}

export interface WindowPlan {
  windows: ScanWindow[];
  maxWindowChars: number;
  overlapChars: number;
}

function longestListPattern(settings: ScanSettings): number {
  let longest = 0;
  for (const entry of settings.allowlist) longest = Math.max(longest, entry.pattern.length);
  for (const entry of settings.blocklist) longest = Math.max(longest, entry.pattern.length);
  return longest;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Move `index` back by one if it would cut a surrogate pair in half. */
function offSurrogatePair(text: string, index: number): number {
  if (
    index > 0 &&
    index < text.length &&
    isHighSurrogate(text.charCodeAt(index - 1)) &&
    isLowSurrogate(text.charCodeAt(index))
  ) {
    return index - 1;
  }
  return index;
}

/** Where to end a window inside running text: a paragraph, else a line, else a word. */
function proseCut(text: string, earliest: number, latest: number): number {
  const region = text.slice(earliest, latest);

  const paragraph = region.lastIndexOf('\n\n');
  if (paragraph !== -1) return earliest + paragraph + 2;

  const line = region.lastIndexOf('\n');
  if (line !== -1) return earliest + line + 1;

  for (let i = region.length - 1; i >= 0; i--) {
    const code = region.charCodeAt(i);
    if (code === 0x20 || code === 0x09 || code === 0x0d) return earliest + i + 1;
  }

  return offSurrogatePair(text, latest);
}

/** Largest element of `sorted` that is `<= limit`, or -1. */
function lastAtOrBefore(sorted: readonly number[], limit: number): number {
  let low = 0;
  let high = sorted.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (sorted[mid] <= limit) {
      found = sorted[mid];
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

/**
 * Split the projection into windows.
 *
 * A window ends on a segment boundary whenever one lies in its last three
 * quarters: a CSV record or a JSON value is never cut, and a list phrase
 * cannot cross that boundary, so those windows do not overlap.
 *
 * Inside one long segment — a `.txt`, a `.md`, an enormous cell — a window
 * ends on a paragraph or line break and the next one starts `overlapChars`
 * earlier. The overlap is at least `max(256, 2 × longest list pattern + 64)`,
 * so an allowlist or blocklist phrase that straddles the cut lies whole in one
 * of the two windows, and the `owned…` bounds say which window's verdict
 * counts there.
 */
export function planWindows(
  projection: Projection,
  settings: ScanSettings,
  requestedMaxWindowChars: number = DEFAULT_MAX_WINDOW_CHARS,
): WindowPlan {
  const text = projection.text;
  const length = text.length;
  const phraseMargin = longestListPattern(settings) + 32;
  const overlapChars = Math.max(MIN_WINDOW_OVERLAP_CHARS, 2 * phraseMargin);
  // Grow the window rather than shrink the overlap below what the lists need.
  const maxWindowChars = Math.max(Math.floor(requestedMaxWindowChars), 4 * overlapChars);
  const boundaries = projection.pieces.map((piece) => piece.start);

  const windows: ScanWindow[] = [];
  let start = 0;
  let ownedFrom = 0;
  let previousCut = 0;

  while (start < length) {
    const latest = start + maxWindowChars;
    if (latest >= length) {
      windows.push({ start, end: length, ownedUntil: length, ownedFrom, previousCut });
      break;
    }

    const boundary = lastAtOrBefore(boundaries, latest);
    if (boundary > start + maxWindowChars / 4) {
      windows.push({ start, end: boundary, ownedUntil: boundary, ownedFrom, previousCut });
      start = boundary;
      ownedFrom = boundary;
      previousCut = boundary;
      continue;
    }

    const cut = proseCut(text, start + Math.floor(maxWindowChars / 2), latest);
    windows.push({ start, end: cut, ownedUntil: cut - phraseMargin, ownedFrom, previousCut });

    // Start the next window on a word boundary where one is near.
    let nextStart = cut - overlapChars;
    for (let back = 0; back < 32; back++) {
      const code = text.charCodeAt(nextStart - back - 1);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
        nextStart -= back;
        break;
      }
    }
    start = offSurrogatePair(text, nextStart);
    ownedFrom = cut - overlapChars + phraseMargin;
    previousCut = cut;
  }

  return { windows, maxWindowChars, overlapChars };
}

/**
 * Convert one window's spans from UTF-8 byte offsets to string indices in a
 * single pass over the window. Byte offsets do not leave the window they
 * arrived in.
 */
export function windowSpansToIndices(windowText: string, spans: readonly PiiSpan[]): ProjectionSpan[] {
  if (spans.length === 0) return [];

  const offsets: number[] = [];
  for (const span of spans) offsets.push(span.start, span.end);
  const order = offsets.map((_, at) => at).sort((a, b) => offsets[a] - offsets[b]);
  const converted = byteOffsetsToStringIndices(
    windowText,
    order.map((at) => offsets[at]),
  );
  const indices = new Array<number>(offsets.length);
  for (let rank = 0; rank < order.length; rank++) indices[order[rank]] = converted[rank];

  const result: ProjectionSpan[] = [];
  for (let at = 0; at < spans.length; at++) {
    const span = spans[at];
    const startChar = indices[2 * at];
    const endChar = indices[2 * at + 1];
    if (endChar <= startChar) continue;
    result.push({
      startChar,
      endChar,
      text: windowText.slice(startChar, endChar),
      entity_type: span.entity_type,
      score: span.score,
      source: span.source,
      ...(span.nerRawLabel ? { nerRawLabel: span.nerRawLabel } : {}),
    });
  }
  return result;
}

/**
 * The review filters of a paste (`prepareReviewSpans`), on string indices and
 * bounded by the window: enabled groups, allowlist, thresholds, blocklist.
 */
export function filterWindowSpans(
  windowText: string,
  spans: readonly ProjectionSpan[],
  settings: ScanSettings,
  adaptiveThresholds: Record<string, number> = {},
): ProjectionSpan[] {
  let kept = spans.filter((span) => {
    const group = groupForEntity(span.entity_type);
    return group !== null && settings.groupsEnabled[group] !== false;
  });

  if (settings.allowlist.length > 0 && kept.length > 0) {
    const allowed: Array<{ start: number; end: number }> = [];
    for (const entry of settings.allowlist) {
      for (const match of matchPattern(windowText, entry.pattern)) allowed.push(match);
    }
    kept = kept.filter((span) => {
      if (allowed.some((range) => range.start <= span.startChar && range.end >= span.endChar)) {
        return false;
      }
      return !settings.allowlist.some((entry) =>
        matchPattern(span.text, entry.pattern).some(
          (match) => match.start === 0 && match.end === span.text.length,
        ),
      );
    });
  }

  kept = kept.filter((span) => {
    const threshold =
      adaptiveThresholds[span.entity_type] ?? resolveThreshold(settings, span.entity_type);
    return span.score >= threshold;
  });

  if (settings.blocklist.length > 0) {
    const present = new Set(kept.map((span) => `${span.startChar}:${span.endChar}`));
    for (const entry of settings.blocklist) {
      for (const match of matchPattern(windowText, entry.pattern)) {
        const key = `${match.start}:${match.end}`;
        if (present.has(key)) continue;
        present.add(key);
        kept.push({
          startChar: match.start,
          endChar: match.end,
          text: match.text,
          entity_type: entry.scope === 'any' ? 'MISC' : entry.scope,
          score: 1.0,
          source: 'manual',
        });
      }
    }
  }

  return kept;
}

function byPosition(a: ProjectionSpan, b: ProjectionSpan): number {
  return a.startChar - b.startChar || b.endChar - a.endChar;
}

/** Join overlapping spans of one entity type into one span each. */
function unionSameType(text: string, spans: readonly ProjectionSpan[]): ProjectionSpan[] {
  const byType = new Map<string, ProjectionSpan[]>();
  for (const span of spans) {
    const bucket = byType.get(span.entity_type);
    if (bucket) bucket.push(span);
    else byType.set(span.entity_type, [span]);
  }

  const joined: ProjectionSpan[] = [];
  for (const bucket of byType.values()) {
    bucket.sort(byPosition);
    let current: ProjectionSpan | null = null;
    for (const span of bucket) {
      if (!current || span.startChar >= current.endChar) {
        current = { ...span };
        joined.push(current);
        continue;
      }
      const stronger: ProjectionSpan = span.score > current.score ? span : current;
      const manual = current.source === 'manual' || span.source === 'manual';
      current.endChar = Math.max(current.endChar, span.endChar);
      current.text = text.slice(current.startChar, current.endChar);
      current.score = stronger.score;
      current.source = manual ? 'manual' : stronger.source;
      if (stronger.nerRawLabel) current.nerRawLabel = stronger.nerRawLabel;
    }
  }
  return joined.sort(byPosition);
}

/** Blocklist matches first, then longer spans, then higher scores. */
function byPriority(a: ProjectionSpan, b: ProjectionSpan): number {
  const manual = Number(b.source === 'manual') - Number(a.source === 'manual');
  if (manual !== 0) return manual;
  const length = b.endChar - b.startChar - (a.endChar - a.startChar);
  if (length !== 0) return length;
  return b.score - a.score || a.startChar - b.startChar;
}

/**
 * Spans of different types that overlap: the stronger keeps its whole range
 * and the weaker keeps whatever the stronger does not cover. Nothing a
 * detector flagged is left uncovered.
 */
function resolveTypeConflicts(text: string, spans: readonly ProjectionSpan[]): ProjectionSpan[] {
  const accepted: ProjectionSpan[] = [];

  for (const candidate of [...spans].sort(byPriority)) {
    let free: Array<{ start: number; end: number }> = [
      { start: candidate.startChar, end: candidate.endChar },
    ];
    for (const taken of accepted) {
      if (taken.endChar <= candidate.startChar || taken.startChar >= candidate.endChar) continue;
      const next: Array<{ start: number; end: number }> = [];
      for (const range of free) {
        if (taken.endChar <= range.start || taken.startChar >= range.end) {
          next.push(range);
          continue;
        }
        if (taken.startChar > range.start) next.push({ start: range.start, end: taken.startChar });
        if (taken.endChar < range.end) next.push({ start: taken.endChar, end: range.end });
      }
      free = next;
      if (free.length === 0) break;
    }

    for (const range of free) {
      let { start, end } = range;
      const whole = start === candidate.startChar && end === candidate.endChar;
      if (!whole) {
        while (start < end && /\s/.test(text.charAt(start))) start++;
        while (end > start && /\s/.test(text.charAt(end - 1))) end--;
        if (end === start) continue;
      }
      accepted.push({ ...candidate, startChar: start, endChar: end, text: text.slice(start, end) });
    }
  }

  return accepted.sort(byPosition);
}

/**
 * Merge what the windows reported into one sorted list without overlaps.
 * The same entity seen by two overlapping windows is kept once; one cut short
 * by a window edge is joined with the rest of it from the next window.
 */
export function mergeWindowSpans(text: string, spans: readonly ProjectionSpan[]): ProjectionSpan[] {
  const joined = unionSameType(text, spans);

  let reach = 0;
  for (const span of joined) {
    if (span.startChar < reach) return resolveTypeConflicts(text, joined);
    reach = span.endChar;
  }
  return joined;
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { name?: unknown }).name === 'AbortError'
  );
}

function tagCodeBlockSpans(segments: readonly Segment[], spans: SegmentSpan[]): void {
  const regionsBySegment = new Map<number, CodeRange[]>();
  for (const span of spans) {
    let regions = regionsBySegment.get(span.segmentIndex);
    if (!regions) {
      const found = findCodeRegions(segments[span.segmentIndex].value);
      found.sort((a, b) => a.start - b.start || a.end - b.end);
      regions = [];
      for (const region of found) {
        const last = regions[regions.length - 1];
        if (last && region.start <= last.end) last.end = Math.max(last.end, region.end);
        else regions.push({ start: region.start, end: region.end });
      }
      regionsBySegment.set(span.segmentIndex, regions);
    }
    if (isInRanges(regions, span.startChar)) {
      span.inCodeBlock = true;
      span.selectedByDefault = false;
    }
  }
}

/**
 * Scan a document window by window, one detection request at a time.
 *
 * Fails closed: a window that errors, throws, or answers without a span list
 * ends the scan with `status: 'error'` and no spans, because a file that was
 * partly scanned must not be presented as scanned. Cancellation is honoured
 * between windows and passed down to the request in flight.
 */
export async function scanDocument(
  input: ScanDocumentInput,
  options: ScanDocumentOptions,
): Promise<ScanDocumentResult> {
  const { detect, settings, signal, onProgress } = options;
  const projection = buildProjection(input.segments);
  const { windows } = planWindows(projection, settings, options.maxWindowChars);
  const windowCount = windows.length;
  const collected: ProjectionSpan[] = [];
  let nerParticipated = windowCount > 0;

  onProgress?.({ completedWindows: 0, totalWindows: windowCount });

  for (let windowIndex = 0; windowIndex < windowCount; windowIndex++) {
    if (signal?.aborted) return { status: 'canceled' };

    const current = windows[windowIndex];
    const windowText = projection.text.slice(current.start, current.end);

    let detection: WindowDetection;
    try {
      detection = await detect(windowText, signal);
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) return { status: 'canceled' };
      return {
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        windowIndex,
        windowCount,
      };
    }

    if (signal?.aborted || detection?.canceled) return { status: 'canceled' };
    if (!detection || typeof detection.error === 'string' || !Array.isArray(detection.spans)) {
      return {
        status: 'error',
        error: detection?.error || 'Detection returned no result.',
        windowIndex,
        windowCount,
      };
    }
    if (detection.nerParticipated !== true) nerParticipated = false;

    const local = filterWindowSpans(
      windowText,
      windowSpansToIndices(windowText, detection.spans),
      settings,
      options.adaptiveThresholds,
    );
    for (const span of local) {
      const startChar = span.startChar + current.start;
      const endChar = span.endChar + current.start;
      // Left to the next window, which sees all of it.
      if (startChar >= current.ownedUntil && current.ownedUntil < current.end) continue;
      // Left to the previous window, which saw all of it.
      if (startChar < current.ownedFrom && endChar <= current.previousCut) continue;
      collected.push({ ...span, startChar, endChar });
    }

    onProgress?.({ completedWindows: windowIndex + 1, totalWindows: windowCount });
  }

  const spans = mapSpansToSegments(
    projection,
    input.segments,
    mergeWindowSpans(projection.text, collected),
  );
  if (input.format === 'md' && settings.skipCodeBlocks) tagCodeBlockSpans(input.segments, spans);

  return { status: 'ok', spans, nerParticipated, windowCount };
}
