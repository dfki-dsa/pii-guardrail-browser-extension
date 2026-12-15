import type { DetectionSource, EntityType, PiiSpan } from './message-types';
import { EntityMap } from './entity-map';
import { createTextOffsetMapper, type TextOffsetMapper } from './text-offsets';
import {
  type IdentityVaultData,
  type IdentityRecord,
  type ReplacementMode,
  upsertEntity,
  activeReplacement,
  normalizeKey,
} from './identity-vault';

export interface AnonymizeResult {
  text: string;
  entityMap: EntityMap;
}

/**
 * Vault-aware anonymisation result. In addition to the rendered text and
 * the conversation EntityMap (kept for backwards compatibility with the
 * de-anon banner), it returns the mutated vault data — the caller is
 * expected to persist it via `saveIdentityVault` — and the list of
 * records that were referenced. The latter is useful for telemetry /
 * "Items used in this paste" UI affordances.
 */
export interface VaultAnonymizeResult extends AnonymizeResult {
  vaultData: IdentityVaultData;
  recordsTouched: IdentityRecord[];
}

/**
 * Sorts spans by start and resolves overlaps so the slicing cursor never
 * moves backwards. A span inside an earlier one is dropped, except that a
 * manual span inside a detected one passes its type on to it; a span that
 * crosses past the end of an earlier one is merged into it, so every byte
 * covered by any span stays covered. On equal starts a manual span wins over
 * a detected one, then the longer span wins; a merge keeps the manual type.
 *
 * @param offsets - A mapper already built for `originalText`, to save building
 *   another; one is built here only if a merge needs it.
 */
export function mergeOverlappingSpans(
  originalText: string,
  spans: PiiSpan[],
  offsets?: TextOffsetMapper,
): PiiSpan[] {
  const sorted = [...spans].sort(
    (a, b) =>
      a.start - b.start ||
      Number(b.source === 'manual') - Number(a.source === 'manual') ||
      (b.end - b.start) - (a.end - a.start),
  );
  const kept: PiiSpan[] = [];
  for (const span of sorted) {
    const prev = kept[kept.length - 1];
    if (!prev || span.start >= prev.end) {
      kept.push(span);
    } else if (span.end > prev.end) {
      const manualWins = span.source === 'manual' && prev.source !== 'manual';
      offsets ??= createTextOffsetMapper(originalText);
      kept[kept.length - 1] = {
        ...prev,
        end: span.end,
        text: offsets.sliceByByteOffsets(prev.start, span.end),
        entity_type: manualWins ? span.entity_type : prev.entity_type,
        source: manualWins ? 'manual' : prev.source,
        score: Math.max(prev.score, span.score),
      };
    } else if (span.source === 'manual' && prev.source !== 'manual') {
      kept[kept.length - 1] = {
        ...prev,
        entity_type: span.entity_type,
        source: 'manual',
        score: Math.max(prev.score, span.score),
      };
    }
  }
  return kept;
}

/**
 * Anonymize text by replacing detected PII spans with typed placeholders.
 *
 * This is the simple, vault-less path retained for backwards compatibility
 * with tests and any caller that does not need cross-session memory.
 * Production code paths should prefer `anonymizeWithVault`.
 *
 * @param originalText - The original text
 * @param spans - Detected PII spans (must not overlap; run merger first)
 * @param existingMap - Optional existing EntityMap to extend (for multi-paste conversations)
 * @returns The anonymized text and the updated entity map
 */
export function anonymize(
  originalText: string,
  spans: PiiSpan[],
  existingMap?: EntityMap
): AnonymizeResult {
  const entityMap = existingMap || new EntityMap();

  if (spans.length === 0) {
    return { text: originalText, entityMap };
  }

  const offsets = createTextOffsetMapper(originalText);
  const sorted = mergeOverlappingSpans(originalText, spans, offsets);

  let result = '';
  let cursor = 0;

  for (const span of sorted) {
    const start = offsets.byteOffsetToStringIndex(span.start);
    const end = offsets.byteOffsetToStringIndex(span.end);
    // Append text before this span
    result += originalText.slice(cursor, start);
    // Replace span with placeholder
    const ph = entityMap.add(span);
    result += ph;
    cursor = end;
  }

  // Append remaining text after last span
  result += originalText.slice(cursor);

  return { text: result, entityMap };
}

/**
 * Vault-aware anonymisation. Looks up each detected span in the vault
 * (creating a new record on miss) and emits the canonical replacement —
 * either the typed placeholder or a realistic synthetic value, depending
 * on the record's per-record `replacementMode` (with `defaultMode` as
 * fallback).
 *
 * Cross-session/cross-provider consistency is achieved naturally: the
 * vault is shared across all conversations and providers in
 * `chrome.storage.local`, so re-pasting the same identity always yields
 * the same replacement.
 *
 * The returned `entityMap` mirrors the chosen replacements so the
 * de-anonymisation banner can still operate without re-loading the
 * vault, and so the WASM-side merger view remains unaware of the vault.
 *
 * @param originalText — text to anonymise.
 * @param spans — detected PII spans, non-overlapping, sorted or unsorted.
 * @param vaultData — current vault state. Mutated in place; caller saves.
 * @param defaultMode — replacement mode to use for records that don't
 *   have an explicit `replacementMode` (effectively "global default").
 * @param existingMap — conversation-scoped EntityMap to extend.
 */
export function anonymizeWithVault(
  originalText: string,
  spans: PiiSpan[],
  vaultData: IdentityVaultData,
  defaultMode: ReplacementMode,
  existingMap?: EntityMap,
): VaultAnonymizeResult {
  const entityMap = existingMap || new EntityMap();
  const recordsTouched: IdentityRecord[] = [];

  if (spans.length === 0) {
    return { text: originalText, entityMap, vaultData, recordsTouched };
  }

  const offsets = createTextOffsetMapper(originalText);
  const sorted = mergeOverlappingSpans(originalText, spans, offsets);
  let result = '';
  let cursor = 0;

  for (const span of sorted) {
    const start = offsets.byteOffsetToStringIndex(span.start);
    const end = offsets.byteOffsetToStringIndex(span.end);

    result += originalText.slice(cursor, start);

    const { record } = upsertEntity(vaultData, span, Date.now(), defaultMode);
    recordsTouched.push(record);

    const replacement = activeReplacement(record, defaultMode);
    entityMap.addExternal(replacement, record.originalText);
    result += replacement;
    cursor = end;
  }

  result += originalText.slice(cursor);

  return { text: result, entityMap, vaultData, recordsTouched };
}

/**
 * A span addressed by UTF-16 string indices rather than UTF-8 byte offsets.
 *
 * The file flow converts byte offsets once, in the window they arrived in, and
 * holds string indices from there on, so replacing k spans in an n-character
 * text costs O(n + k) rather than the O(n·k) of converting each offset from
 * the start of the text.
 */
export interface CharIndexSpan {
  startChar: number;
  endChar: number;
  text: string;
  entity_type: EntityType;
  score: number;
  source?: DetectionSource;
  /**
   * Emit the typed placeholder whatever the record's replacement mode. Used
   * when a broken CSV or JSON file is scanned as plain text: `[TYPE_N]` holds
   * no delimiter, quote or backslash, where a synthetic value can.
   */
  forcePlaceholder?: boolean;
}

/** Where one replacement landed, in both the original and the output text. */
export interface CharIndexReplacement {
  /** Range of the replaced span in the original text. */
  startChar: number;
  endChar: number;
  /** Range of the replacement in the output text. */
  outStart: number;
  outEnd: number;
  replacement: string;
  entity_type: EntityType;
}

export interface CharIndexAnonymizeResult extends AnonymizeResult {
  replacements: CharIndexReplacement[];
}

export interface VaultCharIndexAnonymizeResult extends VaultAnonymizeResult {
  replacements: CharIndexReplacement[];
  /** Records this call added to the vault, each listed once. */
  recordsCreated: IdentityRecord[];
}

/**
 * Vault lookups already made, keyed by entity type and normalised text. Pass
 * one cache to every call that belongs to the same file so an identity that
 * recurs across segments is looked up in the vault once.
 */
export type VaultLookupCache = Map<string, IdentityRecord>;

function charIndexSpanAsPiiSpan(span: CharIndexSpan): PiiSpan {
  return {
    start: span.startChar,
    end: span.endChar,
    entity_type: span.entity_type,
    score: span.score,
    text: span.text,
    source: span.source ?? 'manual',
  };
}

/**
 * One left-to-right splice over index spans. A span that starts before the
 * previous one ended, or lies outside the text, is skipped rather than
 * spliced into a garbled result.
 */
function spliceByCharIndex(
  originalText: string,
  spans: readonly CharIndexSpan[],
  replacementFor: (span: CharIndexSpan) => string,
): { text: string; replacements: CharIndexReplacement[] } {
  const sorted = [...spans].sort((a, b) => a.startChar - b.startChar || a.endChar - b.endChar);
  const parts: string[] = [];
  const replacements: CharIndexReplacement[] = [];
  let cursor = 0;
  let outLength = 0;

  for (const span of sorted) {
    if (
      span.startChar < cursor ||
      span.endChar <= span.startChar ||
      span.endChar > originalText.length
    ) {
      continue;
    }

    const before = originalText.slice(cursor, span.startChar);
    const replacement = replacementFor(span);
    parts.push(before, replacement);
    outLength += before.length;
    replacements.push({
      startChar: span.startChar,
      endChar: span.endChar,
      outStart: outLength,
      outEnd: outLength + replacement.length,
      replacement,
      entity_type: span.entity_type,
    });
    outLength += replacement.length;
    cursor = span.endChar;
  }

  parts.push(originalText.slice(cursor));
  return { text: parts.join(''), replacements };
}

/**
 * Index-based counterpart of `anonymize`: the vault-less path, replacing each
 * span with a typed placeholder from the conversation EntityMap.
 */
export function anonymizeByCharIndex(
  originalText: string,
  spans: readonly CharIndexSpan[],
  existingMap?: EntityMap,
): CharIndexAnonymizeResult {
  const entityMap = existingMap || new EntityMap();

  if (spans.length === 0) {
    return { text: originalText, entityMap, replacements: [] };
  }

  const { text, replacements } = spliceByCharIndex(originalText, spans, (span) =>
    entityMap.add(charIndexSpanAsPiiSpan(span)),
  );
  return { text, entityMap, replacements };
}

/**
 * Index-based counterpart of `anonymizeWithVault`. Makes the same three calls
 * per identity — `upsertEntity`, `activeReplacement`, `entityMap.addExternal` —
 * but looks each distinct (type, normalised text) up in the vault once and
 * reuses the record for its other occurrences. `recordsTouched` and
 * `usageCount` still count every occurrence, as they do for a paste.
 *
 * @param cache — lookups shared with other calls for the same file.
 */
export function anonymizeWithVaultByCharIndex(
  originalText: string,
  spans: readonly CharIndexSpan[],
  vaultData: IdentityVaultData,
  defaultMode: ReplacementMode,
  existingMap?: EntityMap,
  cache: VaultLookupCache = new Map(),
): VaultCharIndexAnonymizeResult {
  const entityMap = existingMap || new EntityMap();
  const recordsTouched: IdentityRecord[] = [];
  const recordsCreated: IdentityRecord[] = [];

  if (spans.length === 0) {
    return { text: originalText, entityMap, vaultData, recordsTouched, recordsCreated, replacements: [] };
  }

  const now = Date.now();
  const mirrored = new Set<string>();

  const { text, replacements } = spliceByCharIndex(originalText, spans, (span) => {
    const key = `${span.entity_type}\u0000${normalizeKey(span.text)}`;
    let record = cache.get(key);
    if (record) {
      record.lastSeenAt = now;
      record.usageCount += 1;
    } else {
      const upserted = upsertEntity(vaultData, charIndexSpanAsPiiSpan(span), now, defaultMode);
      record = upserted.record;
      cache.set(key, record);
      if (upserted.created) recordsCreated.push(record);
    }
    recordsTouched.push(record);

    const replacement = span.forcePlaceholder
      ? record.placeholder
      : activeReplacement(record, defaultMode);
    const mirrorKey = `${record.id}\u0000${replacement}`;
    if (!mirrored.has(mirrorKey)) {
      mirrored.add(mirrorKey);
      entityMap.addExternal(replacement, record.originalText);
    }
    return replacement;
  });

  return { text, entityMap, vaultData, recordsTouched, recordsCreated, replacements };
}
