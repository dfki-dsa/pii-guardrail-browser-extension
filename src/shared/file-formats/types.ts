import type { DetectionSource, EntityType } from '../message-types';

/** Text formats the upload guard reads in Phase 1 (ADR-0003). */
export type FileFormat = 'txt' | 'md' | 'csv' | 'json';

/**
 * What a segment is in its file. A key and a header are schema as often as
 * they are data; a file name is uploaded along with the contents.
 */
export type SegmentRole = 'value' | 'key' | 'header' | 'filename';

/**
 * `text` is free prose (a whole `.txt` or `.md`), `string` a CSV cell or JSON
 * string, `number` a JSON number literal.
 */
export type SegmentValueKind = 'string' | 'number' | 'text';

/**
 * A range of the source string plus the decoded value detection runs on.
 */
export interface Segment {
  /** Position in the owning document's `segments`. */
  index: number;
  /** Range of the encoded token in the source, quotes included. End exclusive. */
  start: number;
  end: number;
  /** Decoded value. Replacements are computed against this. */
  value: string;
  /**
   * Text shown to the detectors in place of `value`, when the two differ.
   * Always the same length as `value`, so indices are interchangeable.
   */
  scanValue?: string;
  role: SegmentRole;
  valueKind?: SegmentValueKind;
  /**
   * Segments that share a record sit side by side in the projection: the
   * cells of one CSV row, the elements of one JSON array.
   */
  record: number;
  /** A JSON key directly followed by its scalar value. */
  joinNext?: boolean;
  /** CSV: the cell was quoted in the source. */
  quoted?: boolean;
  /** CSV: column of the cell within its record. */
  column?: number;
  /** JSON keys: which object the key belongs to, numbered in document order. */
  container?: number;
  /** JSON: position of this token in the document's structural shape. */
  shapeIndex?: number;
}

export interface ParsedDocument {
  format: FileFormat;
  source: string;
  segments: Segment[];
  /**
   * The file could not be parsed as its format and is treated as one block of
   * text. Structure is not guaranteed, and replacements must be typed
   * placeholders.
   */
  fallbackPlainText: boolean;
  /** Why the structured parse was abandoned. */
  fallbackReason?: string;
  /** CSV: the sniffed delimiter. */
  delimiter?: string;
  /** CSV: the first record was judged a header row. */
  hasHeader?: boolean;
}

/** Where one replacement landed inside a segment's new value. */
export interface ReplacementInsertion {
  /** Start of the replaced span in the segment's original value. */
  sourceStart: number;
  /** End of the replaced span in the segment's original value. */
  sourceEnd?: number;
  /** Range of the replacement in the segment's new value. */
  outStart: number;
  outEnd: number;
  replacement: string;
}

/** The new decoded value of one segment. Unlisted segments are unchanged. */
export interface SegmentReplacement {
  segmentIndex: number;
  value: string;
  /** Needed by `.md` and file names; other codecs ignore it. */
  insertions?: readonly ReplacementInsertion[];
}

export interface RebuildResult {
  text: string;
  /** Segments whose value kind changed: a JSON number that became a string. */
  typeChanged: number[];
  /** CSV cells that were given a leading apostrophe to stay inert in a spreadsheet. */
  formulaGuarded: number[];
}

/** How a rebuild treats the values it writes. */
export interface RebuildOptions {
  /**
   * Keep a CSV cell inert when its new value would start a formula and its
   * old one did not. On unless set to false. Restoring turns it off: what it
   * writes are the user's own values, and they have to come back as they were.
   */
  guardFormulas?: boolean;
}

export type EquivalenceResult = { ok: true } | { ok: false; reason: string };

/** A span in projection coordinates, as UTF-16 string indices. */
export interface ProjectionSpan {
  startChar: number;
  endChar: number;
  text: string;
  entity_type: EntityType;
  score: number;
  source: DetectionSource;
  nerRawLabel?: string;
}

/** A span mapped back to the segment it falls in. */
export interface SegmentSpan {
  segmentIndex: number;
  /** Range within the segment's value. End exclusive. */
  startChar: number;
  endChar: number;
  text: string;
  entity_type: EntityType;
  score: number;
  source: DetectionSource;
  role: SegmentRole;
  valueKind?: SegmentValueKind;
  /** The detector's span crossed a separator and was cut at it. */
  splitAcrossSegments?: boolean;
  /** Set for `.md` when `skipCodeBlocks` is on and the span starts in a code region. */
  inCodeBlock?: boolean;
  nerRawLabel?: string;
  /** Whether the review should tick this span before the user has looked. */
  selectedByDefault: boolean;
}
