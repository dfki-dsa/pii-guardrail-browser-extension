/**
 * Privacy Guardrail — Identity Vault
 *
 * Global, cross-session, cross-provider mapping between detected PII and
 * the values used to anonymise it. The vault gives three properties that a
 * conversation-scoped EntityMap cannot:
 *
 *   1. **Consistency** — pasting "John Doe" today in ChatGPT and tomorrow in
 *      Claude resolves to the same placeholder/synthetic, so the LLM sees a
 *      stable identity across sessions and the de-anonymisation step never
 *      ambiguates.
 *   2. **User control** — every record is inspectable and editable from the
 *      options page. The user owns the table; pinned records are immune
 *      to automatic mutation.
 *   3. **Synthetic substitution** — each record carries both a typed
 *      placeholder (`[PERSON_3]`) and a realistic synthetic
 *      (`Jordan Park`). Either may be the active replacement, switchable
 *      per record, and the de-anonymiser knows how to reverse both.
 *
 * Storage uses a single `chrome.storage.local` key (`pg_identity_vault`).
 * Records are looked up by both exact original text and a normalised key
 * (lowercase + collapsed whitespace) so that "John Doe" and "john doe"
 * resolve to the same identity.
 *
 * The vault is intentionally NOT placed in `chrome.storage.sync` — vault
 * contents are plaintext PII and must not be replicated across devices
 * without an explicit user action (export/import, future feature).
 */

import type {
  CommitIdentityVaultRequest,
  CommitIdentityVaultResponse,
  EntityType,
  PiiSpan,
} from './message-types';
import { placeholder } from './constants';
import { generateSyntheticValue, supportsSynthetic } from './synthetic-pool';

/** Active replacement strategy for an individual vault record. */
export type ReplacementMode = 'placeholder' | 'synthetic';

/** A single identity stored in the vault. */
export interface IdentityRecord {
  /** Stable identifier (UUIDv4-ish) — used by UI to address the record. */
  id: string;
  /** Original text exactly as first observed. Whitespace preserved. */
  originalText: string;
  /** Normalised form used for lookup: lowercase, collapsed whitespace. */
  normalizedKey: string;
  /** Entity type assigned at creation; user can edit later. */
  entityType: EntityType;
  /** Typed placeholder (e.g. `[PERSON_3]`). Always present. */
  placeholder: string;
  /** Realistic synthetic replacement, pre-generated at creation. May be
   *  empty string for types where no safe synthetic is available; in that
   *  case `replacementMode` is forced back to 'placeholder'. */
  syntheticValue: string;
  /** Which value is currently emitted by the anonymiser. */
  replacementMode: ReplacementMode;
  /** When pinned, automated logic must not mutate this record. The user
   *  is the only writer. Pinned records survive "Clear unused" actions. */
  pinned: boolean;
  /** Free-text note set by the user. Optional. */
  notes?: string;
  /** Wall-clock millis. */
  createdAt: number;
  updatedAt: number;
  lastSeenAt: number;
  /** How often the record has been hit by the anonymiser. */
  usageCount: number;
}

/** Persisted shape of the entire vault. */
export interface IdentityVaultData {
  records: IdentityRecord[];
  /** Monotonic per-type counters used to generate placeholders + synthetic
   *  pool indices. Lives at vault scope so numbering is consistent across
   *  conversations and providers. */
  counters: Partial<Record<EntityType, number>>;
  /** Schema version for future migrations. */
  version: number;
}

const VAULT_STORAGE_KEY = 'pg_identity_vault';
const CURRENT_SCHEMA_VERSION = 1;

/** Fresh, empty vault state. */
export function emptyVaultData(): IdentityVaultData {
  return { records: [], counters: {}, version: CURRENT_SCHEMA_VERSION };
}

/** Normalise text for lookup: trim + collapse whitespace + lowercase. */
export function normalizeKey(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Generate an id without depending on `crypto.randomUUID` (which is
 *  available in modern Chromium but not in older test runners). */
function makeId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `pg-${Date.now().toString(36)}-${rand}`;
}

/** Validate that a parsed value is a usable record. Used during load to
 *  drop malformed entries instead of crashing the extension. */
function isIdentityRecord(value: unknown): value is IdentityRecord {
  if (!value || typeof value !== 'object') return false;
  const r = value as Partial<IdentityRecord>;
  return (
    typeof r.id === 'string' &&
    typeof r.originalText === 'string' &&
    typeof r.normalizedKey === 'string' &&
    typeof r.entityType === 'string' &&
    typeof r.placeholder === 'string' &&
    typeof r.syntheticValue === 'string' &&
    (r.replacementMode === 'placeholder' || r.replacementMode === 'synthetic') &&
    typeof r.pinned === 'boolean' &&
    typeof r.createdAt === 'number' &&
    typeof r.updatedAt === 'number' &&
    typeof r.lastSeenAt === 'number' &&
    typeof r.usageCount === 'number'
  );
}

/**
 * Load the vault from chrome.storage.local. Always returns a usable
 * IdentityVaultData (synthesises an empty one if storage is empty or the
 * stored value is corrupted).
 */
export async function loadIdentityVault(): Promise<IdentityVaultData> {
  // chrome may be undefined in non-extension contexts (e.g. tests without
  // the harness). Caller is expected to mock it; we just return empty.
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return emptyVaultData();
  }
  const result = await chrome.storage.local.get(VAULT_STORAGE_KEY);
  const stored = result[VAULT_STORAGE_KEY];
  if (!stored || typeof stored !== 'object') return emptyVaultData();

  const records = Array.isArray(stored.records)
    ? stored.records.filter(isIdentityRecord)
    : [];
  const counters: Partial<Record<EntityType, number>> = {};
  if (stored.counters && typeof stored.counters === 'object') {
    for (const [k, v] of Object.entries(stored.counters)) {
      if (typeof v === 'number' && v >= 0 && Number.isFinite(v)) {
        counters[k as EntityType] = v;
      }
    }
  }
  return {
    records,
    counters,
    version: typeof stored.version === 'number' ? stored.version : CURRENT_SCHEMA_VERSION,
  };
}

/** Persist the vault. */
export async function saveIdentityVault(data: IdentityVaultData): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
  await chrome.storage.local.set({ [VAULT_STORAGE_KEY]: data });
}

/** Look up a record by normalised key + entity type. Returns undefined if
 *  there is no match. Lookup is intentionally type-scoped so the same text
 *  detected as different types (e.g. ambiguous "Berlin" — LOCATION vs
 *  ORGANIZATION) yields independent records. */
export function findRecord(
  data: IdentityVaultData,
  text: string,
  entityType: EntityType,
): IdentityRecord | undefined {
  const key = normalizeKey(text);
  return data.records.find(
    (r) => r.entityType === entityType && r.normalizedKey === key,
  );
}

/** All records, sorted most-recently-seen first. Cheap to compute and
 *  convenient for UI rendering. */
export function recordsByRecency(data: IdentityVaultData): IdentityRecord[] {
  return [...data.records].sort((a, b) => b.lastSeenAt - a.lastSeenAt);
}

/**
 * Decide which value the anonymiser should emit for a given record under
 * a given default mode. Synthetic falls back to placeholder when the
 * record's syntheticValue is empty (i.e. type opted out of synthetic).
 */
export function activeReplacement(
  record: IdentityRecord,
  defaultMode: ReplacementMode,
): string {
  const mode = record.replacementMode ?? defaultMode;
  if (mode === 'synthetic' && record.syntheticValue) {
    return record.syntheticValue;
  }
  return record.placeholder;
}

/** Internal helper — pick the placeholder index and pre-generate the
 *  synthetic value based on the per-type counter. Bumps the counter. */
function provisionPlaceholderAndSynthetic(
  data: IdentityVaultData,
  entityType: EntityType,
): { placeholderText: string; syntheticValue: string } {
  const current = data.counters[entityType] ?? 0;
  const idx = current + 1;
  data.counters[entityType] = idx;

  const placeholderText = placeholder(entityType, idx);
  const synthetic = supportsSynthetic(entityType)
    ? generateSyntheticValue(entityType, current /* zero-based pool index */)
    : null;
  return { placeholderText, syntheticValue: synthetic ?? '' };
}

/**
 * Result of upsertEntity: tells the caller whether a new record was
 * created so the UI can show feedback ("Added 'John Doe' to the vault").
 */
export interface UpsertResult {
  record: IdentityRecord;
  created: boolean;
}

/**
 * Look up or create a record for a detected span. The vault counter is
 * advanced only on creation, so re-pasting the same name many times never
 * inflates the placeholder index.
 *
 * Caller is responsible for persisting the updated `data` afterwards via
 * `saveIdentityVault`. Batching multiple upserts before a single save is
 * recommended to minimise storage round-trips.
 *
 * @param data — vault state, mutated in place.
 * @param span — detected PII span (text + entity type are the primary
 *   inputs; score and offsets are recorded only for telemetry).
 * @param now — current timestamp; injected for deterministic tests.
 */
export function upsertEntity(
  data: IdentityVaultData,
  span: PiiSpan,
  now: number = Date.now(),
  defaultMode: ReplacementMode = 'placeholder',
): UpsertResult {
  const existing = findRecord(data, span.text, span.entity_type);
  if (existing) {
    existing.lastSeenAt = now;
    existing.usageCount += 1;
    // Update updatedAt only when a non-trivial mutation happens; bumping
    // it on every paste would make "recently edited" sorting useless.
    return { record: existing, created: false };
  }

  const { placeholderText, syntheticValue } = provisionPlaceholderAndSynthetic(
    data,
    span.entity_type,
  );

  // Honor the global default unless this type has no synthetic to offer,
  // in which case fall back to placeholder so the record isn't stranded
  // in a mode it can never satisfy.
  const initialMode: ReplacementMode =
    defaultMode === 'synthetic' && syntheticValue ? 'synthetic' : 'placeholder';

  const record: IdentityRecord = {
    id: makeId(),
    originalText: span.text,
    normalizedKey: normalizeKey(span.text),
    entityType: span.entity_type,
    placeholder: placeholderText,
    syntheticValue,
    replacementMode: initialMode,
    pinned: false,
    createdAt: now,
    updatedAt: now,
    lastSeenAt: now,
    usageCount: 1,
  };
  data.records.push(record);
  return { record, created: true };
}

/** Update fields on a record by id. Returns the updated record, or
 *  undefined if no matching id exists. */
export function updateRecord(
  data: IdentityVaultData,
  id: string,
  patch: Partial<
    Pick<
      IdentityRecord,
      'replacementMode' | 'syntheticValue' | 'pinned' | 'notes' | 'entityType'
    >
  >,
  now: number = Date.now(),
): IdentityRecord | undefined {
  const record = data.records.find((r) => r.id === id);
  if (!record) return undefined;

  if (patch.replacementMode !== undefined) {
    // Don't allow synthetic mode for records that have no synthetic
    // value (e.g. PASSWORD); silently coerce to placeholder.
    record.replacementMode =
      patch.replacementMode === 'synthetic' && !record.syntheticValue
        ? 'placeholder'
        : patch.replacementMode;
  }
  if (patch.syntheticValue !== undefined) {
    record.syntheticValue = patch.syntheticValue;
  }
  if (patch.pinned !== undefined) {
    record.pinned = patch.pinned;
  }
  if (patch.notes !== undefined) {
    record.notes = patch.notes;
  }
  if (patch.entityType !== undefined) {
    record.entityType = patch.entityType;
  }
  record.updatedAt = now;
  return record;
}

/** Delete a record by id. Returns true if removed, false if no such id. */
export function deleteRecord(data: IdentityVaultData, id: string): boolean {
  const idx = data.records.findIndex((r) => r.id === id);
  if (idx === -1) return false;
  data.records.splice(idx, 1);
  return true;
}

// --- Writing without overwriting ------------------------------------------
//
// The vault is one storage key shared by every chat tab and the options page,
// and `chrome.storage` has no transactions: a read followed by a `set` in one
// context silently discards whatever another context wrote in between. That
// loses records and hands an already-issued placeholder to a second person.
// Every writer therefore says which vault it started from, and the write is
// refused when storage no longer holds that vault.

/** A deep copy, so a caller can work on a vault without changing its source. */
export function cloneVaultData(data: IdentityVaultData): IdentityVaultData {
  return typeof structuredClone === 'function'
    ? structuredClone(data)
    : (JSON.parse(JSON.stringify(data)) as IdentityVaultData);
}

/**
 * A string that is the same for two vaults exactly when they hold the same
 * records, in the same order, with the same counters. Any change a writer can
 * make — a record added, removed, edited or merely used — changes it.
 *
 * It is the whole content in a canonical form and not a digest: a digest
 * collision here would mean an overwrite nobody is told about.
 */
export function vaultFingerprint(data: IdentityVaultData): string {
  const counters = Object.entries(data.counters ?? {})
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const records = (data.records ?? []).map((r) => [
    r.id,
    r.entityType,
    r.normalizedKey,
    r.originalText,
    r.placeholder,
    r.syntheticValue,
    r.replacementMode,
    r.pinned,
    r.notes ?? null,
    r.updatedAt,
    r.lastSeenAt,
    r.usageCount,
  ]);
  return JSON.stringify([data.version, counters, records]);
}

export type VaultCommitResult =
  | { committed: true; vault: IdentityVaultData }
  /** Storage held something else. Nothing was written; this is what it holds. */
  | { committed: false; currentVault: IdentityVaultData };

/** Commits started in this context, one after another. */
let localVaultQueue: Promise<unknown> = Promise.resolve();

function isStaleContextError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return message.includes('context invalidated');
}

function isVaultData(value: unknown): value is IdentityVaultData {
  return !!value && typeof value === 'object' && Array.isArray((value as IdentityVaultData).records);
}

/**
 * Ask the service worker to do the compare-and-write. It is the one context
 * every tab shares, so its queue is the only one that orders writes from
 * different tabs.
 *
 * Null only when there is no worker to ask: no runtime, or no listener that
 * answers at all (unit tests). A worker that was asked and failed — an error
 * reply, a dropped message, a reply of the wrong shape — is an error. The
 * write may or may not have happened, and a check made here instead would sit
 * outside the worker's queue, where two tabs can interleave and one erase
 * what the other just saved.
 */
async function commitThroughServiceWorker(
  expectedFingerprint: string,
  nextVault: IdentityVaultData,
): Promise<{ committed: true } | { committed: false; currentVault: IdentityVaultData } | null> {
  if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') return null;

  const request: CommitIdentityVaultRequest = {
    type: 'COMMIT_IDENTITY_VAULT',
    payload: { expectedFingerprint, nextVault },
  };
  let response: CommitIdentityVaultResponse | undefined;
  try {
    response = (await chrome.runtime.sendMessage(request)) as CommitIdentityVaultResponse | undefined;
  } catch (error) {
    // Includes an extension reloaded under the page, which cannot write to
    // storage either.
    if (isStaleContextError(error)) throw error;
    throw new Error(`Vault commit failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (response === undefined) return null;
  if (response?.type !== 'COMMIT_IDENTITY_VAULT_RESULT' || !response.payload) {
    const reason = (response as { error?: unknown } | null)?.error;
    throw new Error(`Vault commit failed: ${typeof reason === 'string' ? reason : 'unexpected reply'}`);
  }
  if (response.payload.committed) return { committed: true };
  if (!isVaultData(response.payload.currentVault)) {
    throw new Error('Vault commit failed: refusal without the stored vault');
  }
  return { committed: false, currentVault: response.payload.currentVault };
}

/**
 * Write `nextVault` only if storage still holds `expectedBase`, the vault
 * `nextVault` was built from. When it does not, nothing is written and the
 * caller is handed what storage holds, to rebuild on and try again.
 *
 * The comparison and the write happen in the service worker, behind its
 * queue. Where no service worker answers — unit tests, or the worker itself —
 * the same check is made here, which still orders the writes of this context.
 */
export function commitIdentityVaultIfUnchanged(
  nextVault: IdentityVaultData,
  expectedBase: IdentityVaultData,
): Promise<VaultCommitResult> {
  // Taken now: both objects belong to the caller and may change before this
  // commit reaches the front of the queue.
  const expectedFingerprint = vaultFingerprint(expectedBase);
  const snapshot = cloneVaultData(nextVault);

  const run = async (): Promise<VaultCommitResult> => {
    const remote = await commitThroughServiceWorker(expectedFingerprint, snapshot);
    if (remote) {
      return remote.committed ? { committed: true, vault: nextVault } : remote;
    }

    const current = await loadIdentityVault();
    if (vaultFingerprint(current) !== expectedFingerprint) {
      return { committed: false, currentVault: current };
    }
    await saveIdentityVault(snapshot);
    return { committed: true, vault: nextVault };
  };

  const result = localVaultQueue.then(run, run);
  localVaultQueue = result.catch(() => undefined);
  return result;
}

export type VaultTransactionStep<T> =
  | { ok: true; vault: IdentityVaultData; value: T }
  /** Nothing to write. The transaction ends with `value`. */
  | { ok: false; value: T };

export interface VaultTransactionResult<T> {
  committed: boolean;
  /** The vault as written. Present when `committed`. */
  vault?: IdentityVaultData;
  /** What the last run of `apply` returned. */
  value: T;
  /** Set when every attempt found storage changed again. Nothing was written. */
  conflict?: true;
}

/**
 * Read the vault, change it, and write it back — repeating the change on
 * whatever storage holds whenever another writer got there first.
 *
 * `apply` is given a copy it may modify and return. It can run several times,
 * so it must derive everything from the vault it is given.
 */
export async function transactIdentityVault<T>(
  apply: (latest: IdentityVaultData) => VaultTransactionStep<T>,
  maxAttempts = 8,
): Promise<VaultTransactionResult<T>> {
  let base = await loadIdentityVault();
  for (let attempt = 1; ; attempt++) {
    const step = apply(cloneVaultData(base));
    if (!step.ok) return { committed: false, value: step.value };

    const result = await commitIdentityVaultIfUnchanged(step.vault, base);
    if (result.committed) return { committed: true, vault: step.vault, value: step.value };
    if (attempt >= maxAttempts) return { committed: false, value: step.value, conflict: true };
    base = result.currentVault;
  }
}

/**
 * The type and number a canonical placeholder was issued under. Read from the
 * placeholder and not from `entityType`, which the user can change afterwards.
 */
function placeholderIssue(record: IdentityRecord): { type: EntityType; index: number } | null {
  const match = /^\[([A-Z_]+)_(\d+)\]$/.exec(record.placeholder);
  return match ? { type: match[1] as EntityType, index: parseInt(match[2], 10) } : null;
}

/**
 * Carry what one writer did to `base` over to `current`, the vault another
 * writer has stored since. For a writer whose replacements are already on the
 * page and cannot be renumbered: a paste.
 *
 * Everything in `current` is kept. Records `mine` added are added; records it
 * used have their use counted on top of what `current` says. A record
 * `current` no longer has was deleted on purpose and stays deleted. Counters
 * end up at or above every placeholder in the result, so the next identity
 * anywhere gets a number nobody holds.
 *
 * Two writers that started from the same vault can issue the same token to
 * different identities: both tabs give their first new address `[EMAIL_1]`.
 * The vault must keep one identity per token, or every later restore of that
 * token is a guess. So a record `mine` added whose placeholder or synthetic
 * value `current` already holds is not added as it is:
 *
 * - if `current` holds that token for the same identity, the two are one
 *   record and the paste's use is counted on it;
 * - otherwise the paste's record is issued a fresh number. `current` keeps the
 *   token, because it is stored and other tabs may already resolve it. The
 *   pasting tab still resolves its own text through its session ledger, and
 *   its next paste of that identity uses the new token.
 *
 * And one identity is one record whatever its token: when `current` already
 * has the identity (same type and normalized text) under another token, the
 * paste's use is counted on that record and no second one is added. As with a
 * renumbered token, the pasting tab resolves what it pasted through its
 * session ledger, and its next paste of that identity uses the stored token.
 */
export function mergeVaultChanges(
  base: IdentityVaultData,
  mine: IdentityVaultData,
  current: IdentityVaultData,
): IdentityVaultData {
  const merged = cloneVaultData(current);
  const baseById = new Map(base.records.map((record) => [record.id, record]));
  const mergedById = new Map(merged.records.map((record) => [record.id, record]));

  // Counters first, at or above every number either side has handed out, so
  // a number issued below to settle a clash is one nobody holds.
  for (const [type, count] of Object.entries(mine.counters)) {
    const key = type as EntityType;
    if (typeof count === 'number' && count > (merged.counters[key] ?? 0)) merged.counters[key] = count;
  }
  for (const record of [...merged.records, ...mine.records]) {
    const issued = placeholderIssue(record);
    if (issued && issued.index > (merged.counters[issued.type] ?? 0)) merged.counters[issued.type] = issued.index;
  }

  /** Every placeholder and synthetic value in `merged`, to its record. */
  const holders = new Map<string, IdentityRecord>();
  const claim = (record: IdentityRecord): void => {
    holders.set(record.placeholder, record);
    if (record.syntheticValue) holders.set(record.syntheticValue, record);
  };
  const holderOf = (record: IdentityRecord): IdentityRecord | undefined =>
    holders.get(record.placeholder) ?? (record.syntheticValue ? holders.get(record.syntheticValue) : undefined);
  merged.records.forEach(claim);

  /** Each identity in `merged`, to its record. */
  const identityKey = (record: IdentityRecord): string => `${record.entityType}\u0000${record.normalizedKey}`;
  const byIdentity = new Map<string, IdentityRecord>();
  for (const record of merged.records) {
    if (!byIdentity.has(identityKey(record))) byIdentity.set(identityKey(record), record);
  }

  for (const record of mine.records) {
    const before = baseById.get(record.id);
    const existing = mergedById.get(record.id);
    if (!before) {
      if (existing) continue;
      const added = { ...record };
      const same = byIdentity.get(identityKey(added));
      if (same) {
        same.usageCount += added.usageCount;
        if (added.lastSeenAt > same.lastSeenAt) same.lastSeenAt = added.lastSeenAt;
        continue;
      }
      while (holderOf(added)) {
        const fresh = provisionPlaceholderAndSynthetic(merged, added.entityType);
        added.placeholder = fresh.placeholderText;
        added.syntheticValue = fresh.syntheticValue;
      }
      merged.records.push(added);
      mergedById.set(added.id, added);
      byIdentity.set(identityKey(added), added);
      claim(added);
      continue;
    }
    if (!existing) continue;
    const uses = record.usageCount - before.usageCount;
    if (uses > 0) existing.usageCount += uses;
    if (record.lastSeenAt > existing.lastSeenAt) existing.lastSeenAt = record.lastSeenAt;
  }

  return merged;
}
