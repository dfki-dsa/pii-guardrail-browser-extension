import type { PiiSpan } from './message-types';
import { EntityMap } from './entity-map';
import { byteOffsetToStringIndex, sliceTextByByteOffsets } from './text-offsets';
import {
  type IdentityVaultData,
  type IdentityRecord,
  type ReplacementMode,
  upsertEntity,
  activeReplacement,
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
 */
export function mergeOverlappingSpans(originalText: string, spans: PiiSpan[]): PiiSpan[] {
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
      kept[kept.length - 1] = {
        ...prev,
        end: span.end,
        text: sliceTextByByteOffsets(originalText, prev.start, span.end),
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

  const sorted = mergeOverlappingSpans(originalText, spans);

  let result = '';
  let cursor = 0;

  for (const span of sorted) {
    const start = byteOffsetToStringIndex(originalText, span.start);
    const end = byteOffsetToStringIndex(originalText, span.end);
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

  const sorted = mergeOverlappingSpans(originalText, spans);
  let result = '';
  let cursor = 0;

  for (const span of sorted) {
    const start = byteOffsetToStringIndex(originalText, span.start);
    const end = byteOffsetToStringIndex(originalText, span.end);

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
