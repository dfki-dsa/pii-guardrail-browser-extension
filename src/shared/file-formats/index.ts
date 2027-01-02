import {
  anonymizeByCharIndex,
  anonymizeWithVaultByCharIndex,
  type CharIndexSpan,
  type VaultLookupCache,
} from '../anonymizer';
import { EntityMap } from '../entity-map';
import type { IdentityRecord, IdentityVaultData, ReplacementMode } from '../identity-vault';
import { parseCsv, rebuildCsv, verifyCsvEquivalence } from './csv-codec';
import { filenameSegment, rebuildFilename } from './filename';
import { parseJson, rebuildJson, verifyJsonEquivalence } from './json-codec';
import { parseMd, rebuildMd } from './md-codec';
import { parseTxt, rebuildWholeText } from './txt-codec';
import type {
  EquivalenceResult,
  FileFormat,
  ParsedDocument,
  RebuildOptions,
  RebuildResult,
  Segment,
  SegmentReplacement,
  SegmentSpan,
} from './types';

export * from './types';
export * from './encoding';
export * from './filename';
export * from './projection';
export * from './window-scanner';
export { parseTxt } from './txt-codec';
export { parseMd, rebuildMd, findMarkdownCodeRanges } from './md-codec';
export {
  parseCsv,
  rebuildCsv,
  verifyCsvEquivalence,
  sniffCsvDelimiter,
  startsWithFormulaTrigger,
} from './csv-codec';
export { parseJson, rebuildJson, verifyJsonEquivalence } from './json-codec';
export * from './zip-reader';
export * from './zip-writer';
export { extractDocx, type OfficeExtractResult } from './docx-extract';
export { extractXlsx, MAX_XLSX_COLS, MAX_XLSX_ROWS } from './xlsx-extract';
import {
  prepareDocxRewrite,
  prepareXlsxRewrite,
  type OfficeRewritePlan,
  type OfficeRewritePrepareResult,
} from './office-rewrite';

export {
  prepareDocxRewrite,
  prepareXlsxRewrite,
  type OfficeRewritePlan,
  type OfficeRewritePrepareResult,
};

export type OfficeSanitizeResult =
  | {
      ok: true;
      bytes: Uint8Array;
      filename?: string;
      entityMap: EntityMap;
      recordsTouched: IdentityRecord[];
      recordsCreated: IdentityRecord[];
      replacedCount: number;
      tokens: string[];
    }
  | { ok: false; reason: string };

function computeSegmentReplacements(
  segments: readonly Segment[],
  approvedSpans: readonly SegmentSpan[],
  options: SanitizeOptions,
  forcePlaceholder: boolean,
): {
  entityMap: EntityMap;
  recordsTouched: IdentityRecord[];
  recordsCreated: IdentityRecord[];
  documentReplacements: SegmentReplacement[];
  filenameReplacement?: SegmentReplacement;
  replacedCount: number;
  tokens: string[];
} {
  const entityMap = options.entityMap ?? new EntityMap();
  const cache: VaultLookupCache = new Map();
  const recordsTouched: IdentityRecord[] = [];
  const recordsCreated: IdentityRecord[] = [];

  const spansBySegment = new Map<number, CharIndexSpan[]>();
  for (const span of approvedSpans) {
    if (!segments[span.segmentIndex]) continue;
    const charSpan: CharIndexSpan = {
      startChar: span.startChar,
      endChar: span.endChar,
      text: span.text,
      entity_type: span.entity_type,
      score: span.score,
      source: span.source,
      ...(forcePlaceholder ? { forcePlaceholder: true } : {}),
    };
    const list = spansBySegment.get(span.segmentIndex);
    if (list) list.push(charSpan);
    else spansBySegment.set(span.segmentIndex, [charSpan]);
  }

  const documentReplacements: SegmentReplacement[] = [];
  let filenameReplacement: SegmentReplacement | undefined;
  let replacedCount = 0;
  const tokens = new Set<string>();

  for (const [segmentIndex, spans] of spansBySegment) {
    const segment = segments[segmentIndex];
    let result;
    if (options.vault) {
      const vaultResult = anonymizeWithVaultByCharIndex(
        segment.value,
        spans,
        options.vault.data,
        options.vault.defaultMode,
        entityMap,
        cache,
      );
      recordsTouched.push(...vaultResult.recordsTouched);
      recordsCreated.push(...vaultResult.recordsCreated);
      result = vaultResult;
    } else {
      result = anonymizeByCharIndex(segment.value, spans, entityMap);
    }
    replacedCount += result.replacements.length;
    for (const entry of result.replacements) tokens.add(entry.replacement);

    const replacement: SegmentReplacement = {
      segmentIndex: segment.index,
      value: result.text,
      insertions: result.replacements.map((entry) => ({
        sourceStart: entry.startChar,
        sourceEnd: entry.endChar,
        outStart: entry.outStart,
        outEnd: entry.outEnd,
        replacement: entry.replacement,
      })),
    };
    if (segment.role === 'filename') filenameReplacement = replacement;
    else documentReplacements.push(replacement);
  }

  return {
    entityMap,
    recordsTouched,
    recordsCreated,
    documentReplacements,
    filenameReplacement,
    replacedCount,
    tokens: [...tokens],
  };
}

/** Rewrite an allowlisted Office document in place and strip its metadata. */
export function sanitizeOfficePlan(
  plan: OfficeRewritePlan,
  segments: readonly Segment[],
  approvedSpans: readonly SegmentSpan[],
  options: SanitizeOptions = {},
): OfficeSanitizeResult {
  const computed = computeSegmentReplacements(segments, approvedSpans, options, false);
  const bytes = plan.rebuild(computed.documentReplacements);
  return {
    ok: true,
    bytes,
    ...(options.filename !== undefined
      ? { filename: rebuildFilename(options.filename, computed.filenameReplacement) }
      : {}),
    entityMap: computed.entityMap,
    recordsTouched: computed.recordsTouched,
    recordsCreated: computed.recordsCreated,
    replacedCount: computed.replacedCount,
    tokens: computed.tokens,
  };
}

/** Sanitize only filename-segment spans (used for pixel-redacted OCR images). */
export function sanitizeFilenameSpans(
  segments: readonly Segment[],
  filenameSpans: readonly SegmentSpan[],
  options: SanitizeOptions & { filename: string },
): {
  filename: string;
  entityMap: EntityMap;
  recordsCreated: IdentityRecord[];
  tokens: string[];
} {
  const computed = computeSegmentReplacements(segments, filenameSpans, options, false);
  return {
    filename: rebuildFilename(options.filename, computed.filenameReplacement),
    entityMap: computed.entityMap,
    recordsCreated: computed.recordsCreated,
    tokens: computed.tokens,
  };
}

/** Parse decoded text into segments by format. Never throws on malformed input. */
export function parseDocument(format: FileFormat, source: string): ParsedDocument {
  switch (format) {
    case 'txt':
      return parseTxt(source);
    case 'md':
      return parseMd(source);
    case 'csv':
      return parseCsv(source);
    case 'json':
      return parseJson(source);
  }
}

/**
 * Splice the changed segments back into the source. With no replacements the
 * result is the source, character for character.
 */
export function rebuildDocument(
  doc: ParsedDocument,
  replacements: readonly SegmentReplacement[],
  options: RebuildOptions = {},
): RebuildResult {
  switch (doc.format) {
    case 'txt':
      return rebuildWholeText(doc, replacements);
    case 'md':
      return rebuildMd(doc, replacements);
    case 'csv':
      return rebuildCsv(doc, replacements, options);
    case 'json':
      return rebuildJson(doc, replacements);
  }
}

/** Parse the output again and require the structure the source had. */
export function verifyEquivalence(
  doc: ParsedDocument,
  output: string,
  replacements: readonly SegmentReplacement[] = [],
  options: RebuildOptions = {},
): EquivalenceResult {
  switch (doc.format) {
    case 'csv':
      return verifyCsvEquivalence(doc, output, replacements, options);
    case 'json':
      return verifyJsonEquivalence(doc, output, replacements);
    default:
      return { ok: true };
  }
}

export interface ScanSegments {
  /** The document's segments, then the file name's. Document indices are unchanged. */
  segments: Segment[];
  /** Position of the file-name segment in `segments`, or null when there is none. */
  filenameSegmentIndex: number | null;
}

/**
 * Everything to scan for one file: the document's segments, plus the file
 * name's stem as a segment of its own in a record of its own.
 */
export function scanSegmentsFor(doc: ParsedDocument, filename?: string): ScanSegments {
  const segments = [...doc.segments];
  if (filename === undefined) return { segments, filenameSegmentIndex: null };

  const lastRecord = segments.length > 0 ? segments[segments.length - 1].record : -1;
  const segment = filenameSegment(filename, segments.length, lastRecord + 1);
  if (!segment) return { segments, filenameSegmentIndex: null };

  segments.push(segment);
  return { segments, filenameSegmentIndex: segment.index };
}

export interface SanitizeOptions {
  /** The original file name, when its stem was scanned through `scanSegmentsFor`. */
  filename?: string;
  /**
   * The identity vault, when it is on. `data` is mutated; pass a copy and save
   * it only when the result is `ok`, so a file that fails its equivalence
   * check leaves no records behind.
   */
  vault?: { data: IdentityVaultData; defaultMode: ReplacementMode };
  /** Conversation EntityMap to extend. */
  entityMap?: EntityMap;
}

export type SanitizeResult =
  | {
      ok: true;
      text: string;
      /** The output file name; the original when no span in it was approved. */
      filename?: string;
      entityMap: EntityMap;
      /** Vault records referenced, one entry per replaced occurrence. Empty with the vault off. */
      recordsTouched: IdentityRecord[];
      /** Vault records this file added. */
      recordsCreated: IdentityRecord[];
      /** Segments whose JSON number became a string. */
      typeChanged: number[];
      /** CSV cells given a leading apostrophe by the formula-injection guard. */
      formulaGuarded: number[];
      replacedCount: number;
      /**
       * Every distinct replacement written into the file or its name, as
       * emitted — before a file-name replacement is sanitized.
       */
      tokens: string[];
    }
  | { ok: false; reason: string };

/**
 * Replace the approved spans and rebuild the file.
 *
 * `segments` is the array that was scanned (`scanSegmentsFor`), and each
 * span's `segmentIndex` a position in it. Replacement has the semantics of a
 * paste: the shared vault when it is on, the conversation EntityMap when it is
 * off. In plain-text fallback every replacement is the typed placeholder.
 *
 * Both invariants of ADR-0003 are enforced here. If the codec does not give
 * back the source unchanged for no replacements, or the output does not have
 * the structure of the source, the result is `ok: false` and there is no text
 * to upload.
 */
export function sanitizeDocument(
  doc: ParsedDocument,
  segments: readonly Segment[],
  approvedSpans: readonly SegmentSpan[],
  options: SanitizeOptions = {},
): SanitizeResult {
  if (rebuildDocument(doc, []).text !== doc.source) {
    return { ok: false, reason: 'The file could not be reproduced exactly, so it was not rewritten.' };
  }

  const computed = computeSegmentReplacements(segments, approvedSpans, options, doc.fallbackPlainText);
  const rebuilt = rebuildDocument(doc, computed.documentReplacements);
  const equivalence = verifyEquivalence(doc, rebuilt.text, computed.documentReplacements);
  if (!equivalence.ok) return { ok: false, reason: equivalence.reason };

  return {
    ok: true,
    text: rebuilt.text,
    ...(options.filename !== undefined
      ? { filename: rebuildFilename(options.filename, computed.filenameReplacement) }
      : {}),
    entityMap: computed.entityMap,
    recordsTouched: computed.recordsTouched,
    recordsCreated: computed.recordsCreated,
    typeChanged: rebuilt.typeChanged,
    formulaGuarded: rebuilt.formulaGuarded,
    replacedCount: computed.replacedCount,
    tokens: computed.tokens,
  };
}
