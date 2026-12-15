import {
  cloneVaultData,
  commitIdentityVaultIfUnchanged,
  emptyVaultData,
  loadIdentityVault,
  mergeVaultChanges,
  transactIdentityVault,
  updateRecord,
  upsertEntity,
  vaultFingerprint,
  type IdentityVaultData,
} from '../../src/shared/identity-vault';
import type { EntityType, PiiSpan } from '../../src/shared/message-types';

/**
 * Writing the vault without overwriting what another tab wrote. The vault is
 * one storage key shared by every chat tab and the options page; these tests
 * play two writers against each other on a storage that behaves like the real
 * one — every read and write is a copy.
 */

const VAULT_KEY = 'pg_identity_vault';

function span(text: string, entityType: EntityType = 'EMAIL'): PiiSpan {
  return { start: 0, end: text.length, entity_type: entityType, score: 0.9, text, source: 'regex' };
}

function vaultWith(...texts: string[]): IdentityVaultData {
  const vault = emptyVaultData();
  for (const text of texts) upsertEntity(vault, span(text), 1000);
  return vault;
}

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function pairs(vault: IdentityVaultData): Array<[string, string]> {
  return vault.records.map((record) => [record.placeholder, record.originalText]);
}

let store: Record<string, unknown>;
let sendMessage: jest.Mock;

/** What another tab does: an unconditional write, as far as this context can tell. */
function otherTabWrites(vault: IdentityVaultData): void {
  store[VAULT_KEY] = copy(vault);
}

function stored(): IdentityVaultData {
  return copy(store[VAULT_KEY]) as IdentityVaultData;
}

beforeEach(() => {
  store = {};
  (chrome.storage.local.get as jest.Mock).mockReset().mockImplementation(async (key: string) =>
    store[key] === undefined ? {} : { [key]: copy(store[key]) },
  );
  (chrome.storage.local.set as jest.Mock).mockReset().mockImplementation(async (value: Record<string, unknown>) => {
    Object.assign(store, copy(value));
  });
  // Nothing answers: the service worker is not there, as in every unit test.
  sendMessage = chrome.runtime.sendMessage as jest.Mock;
  sendMessage.mockReset().mockResolvedValue(undefined);
});

describe('vaultFingerprint', () => {
  test('is the same for a vault and a copy of it', () => {
    const vault = vaultWith('a@example.com', 'b@example.com');

    expect(vaultFingerprint(copy(vault))).toBe(vaultFingerprint(vault));
    expect(vaultFingerprint(cloneVaultData(vault))).toBe(vaultFingerprint(vault));
  });

  test('does not depend on the order the counters were written in', () => {
    const a = emptyVaultData();
    a.counters = { EMAIL: 2, PERSON: 1 };
    const b = emptyVaultData();
    b.counters = { PERSON: 1, EMAIL: 2 };

    expect(vaultFingerprint(a)).toBe(vaultFingerprint(b));
  });

  test.each<[string, (vault: IdentityVaultData) => void]>([
    ['a record added', (vault) => void upsertEntity(vault, span('c@example.com'), 2000)],
    ['a record removed', (vault) => void vault.records.pop()],
    ['a record used again', (vault) => void upsertEntity(vault, span('a@example.com'), 2000)],
    ['a counter moved', (vault) => void (vault.counters.EMAIL = 9)],
    ['a counter added', (vault) => void (vault.counters.PERSON = 1)],
    ['a note written', (vault) => void updateRecord(vault, vault.records[0].id, { notes: 'work' }, 1000)],
    ['a record pinned', (vault) => void updateRecord(vault, vault.records[0].id, { pinned: true }, 1000)],
    ['a synthetic value edited', (vault) => void updateRecord(vault, vault.records[0].id, { syntheticValue: 'x@y.z' }, 1000)],
    ['a replacement mode switched', (vault) => void (vault.records[0].replacementMode = 'synthetic')],
    ['a type corrected', (vault) => void (vault.records[0].entityType = 'USERNAME')],
    ['an original changed', (vault) => void (vault.records[0].originalText = 'A@example.com')],
    ['a placeholder changed', (vault) => void (vault.records[0].placeholder = '[EMAIL_7]')],
    ['an edit time moved', (vault) => void (vault.records[0].updatedAt += 1)],
    ['two records swapped', (vault) => void vault.records.reverse()],
    ['the version raised', (vault) => void (vault.version += 1)],
  ])('changes with %s', (_what, mutate) => {
    const vault = vaultWith('a@example.com', 'b@example.com');
    const before = vaultFingerprint(vault);

    mutate(vault);

    expect(vaultFingerprint(vault)).not.toBe(before);
  });

  test('treats a missing note and no note alike, as storage does', () => {
    const vault = vaultWith('a@example.com');
    const withUndefined = cloneVaultData(vault);
    withUndefined.records[0].notes = undefined;

    expect(vaultFingerprint(withUndefined)).toBe(vaultFingerprint(vault));
  });
});

describe('commitIdentityVaultIfUnchanged', () => {
  test('writes when storage still holds the vault the change started from', async () => {
    const base = vaultWith('a@example.com');
    otherTabWrites(base);
    const next = cloneVaultData(base);
    upsertEntity(next, span('mine@example.com'), 2000);

    const result = await commitIdentityVaultIfUnchanged(next, base);

    expect(result).toEqual({ committed: true, vault: next });
    expect(pairs(stored())).toEqual([
      ['[EMAIL_1]', 'a@example.com'],
      ['[EMAIL_2]', 'mine@example.com'],
    ]);
  });

  test('an empty storage counts as the empty vault', async () => {
    const next = vaultWith('mine@example.com');

    const result = await commitIdentityVaultIfUnchanged(next, emptyVaultData());

    expect(result.committed).toBe(true);
    expect(pairs(stored())).toEqual([['[EMAIL_1]', 'mine@example.com']]);
  });

  test('refuses, writes nothing and hands back what storage holds when another tab wrote first', async () => {
    const base = emptyVaultData();
    const mine = vaultWith('mine@example.com');
    const theirs = vaultWith('other.tab@example.com');
    otherTabWrites(theirs);

    const result = await commitIdentityVaultIfUnchanged(mine, base);

    expect(result.committed).toBe(false);
    expect(result.committed === false && pairs(result.currentVault)).toEqual([['[EMAIL_1]', 'other.tab@example.com']]);
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
    // The other tab's `[EMAIL_1]` is still the other tab's.
    expect(pairs(stored())).toEqual([['[EMAIL_1]', 'other.tab@example.com']]);
  });

  test('two commits from the same starting point: the first is written, the second is refused', async () => {
    const base = emptyVaultData();
    const first = vaultWith('first@example.com');
    const second = vaultWith('second@example.com');

    const [a, b] = await Promise.all([
      commitIdentityVaultIfUnchanged(first, base),
      commitIdentityVaultIfUnchanged(second, base),
    ]);

    expect(a.committed).toBe(true);
    expect(b.committed).toBe(false);
    expect(b.committed === false && pairs(b.currentVault)).toEqual([['[EMAIL_1]', 'first@example.com']]);
    expect(pairs(stored())).toEqual([['[EMAIL_1]', 'first@example.com']]);
  });

  test('judges by the vaults as they were when the commit was asked for', async () => {
    const base = emptyVaultData();
    const next = vaultWith('mine@example.com');

    const pending = commitIdentityVaultIfUnchanged(next, base);
    // The caller carries on with its objects while the commit is queued.
    upsertEntity(base, span('later@example.com'), 3000);
    upsertEntity(next, span('later@example.com'), 3000);

    await expect(pending).resolves.toEqual(expect.objectContaining({ committed: true }));
    expect(pairs(stored())).toEqual([['[EMAIL_1]', 'mine@example.com']]);
  });

  test('a failed write does not block the commits behind it', async () => {
    (chrome.storage.local.set as jest.Mock).mockRejectedValueOnce(new Error('quota exceeded'));
    const base = emptyVaultData();

    const failing = commitIdentityVaultIfUnchanged(vaultWith('first@example.com'), base);
    const next = commitIdentityVaultIfUnchanged(vaultWith('second@example.com'), base);

    await expect(failing).rejects.toThrow('quota exceeded');
    await expect(next).resolves.toEqual(expect.objectContaining({ committed: true }));
    expect(pairs(stored())).toEqual([['[EMAIL_1]', 'second@example.com']]);
  });

  describe('through the service worker', () => {
    test('sends the fingerprint of the starting point and the vault to write, and writes nothing itself', async () => {
      const base = vaultWith('a@example.com');
      const next = cloneVaultData(base);
      upsertEntity(next, span('mine@example.com'), 2000);
      sendMessage.mockResolvedValue({ type: 'COMMIT_IDENTITY_VAULT_RESULT', payload: { committed: true, vault: copy(next) } });

      const result = await commitIdentityVaultIfUnchanged(next, base);

      expect(sendMessage).toHaveBeenCalledWith({
        type: 'COMMIT_IDENTITY_VAULT',
        payload: { expectedFingerprint: vaultFingerprint(base), nextVault: next },
      });
      expect(result).toEqual({ committed: true, vault: next });
      expect(chrome.storage.local.get).not.toHaveBeenCalled();
      expect(chrome.storage.local.set).not.toHaveBeenCalled();
    });

    test('passes on a refusal with the vault the worker found', async () => {
      const theirs = vaultWith('other.tab@example.com');
      sendMessage.mockResolvedValue({
        type: 'COMMIT_IDENTITY_VAULT_RESULT',
        payload: { committed: false, currentVault: theirs },
      });

      const result = await commitIdentityVaultIfUnchanged(vaultWith('mine@example.com'), emptyVaultData());

      expect(result).toEqual({ committed: false, currentVault: theirs });
      expect(chrome.storage.local.set).not.toHaveBeenCalled();
    });

    test.each<[string, () => void]>([
      ['answers with an error', () => sendMessage.mockResolvedValue({ error: 'storage write failed' })],
      ['cannot be reached', () => sendMessage.mockRejectedValue(new Error('Could not establish connection. Receiving end does not exist.'))],
      ['drops the message', () => sendMessage.mockRejectedValue(new Error('The message port closed before a response was received.'))],
      ['refuses without saying what it found', () => sendMessage.mockResolvedValue({ type: 'COMMIT_IDENTITY_VAULT_RESULT', payload: { committed: false } })],
    ])('a worker that %s: the commit fails, and nothing is written here instead', async (_what, arrange) => {
      arrange();
      otherTabWrites(vaultWith('other.tab@example.com'));
      (chrome.storage.local.set as jest.Mock).mockClear();

      await expect(
        commitIdentityVaultIfUnchanged(vaultWith('mine@example.com'), emptyVaultData()),
      ).rejects.toThrow('Vault commit failed');
      expect(chrome.storage.local.set).not.toHaveBeenCalled();
      expect(pairs(stored())).toEqual([['[EMAIL_1]', 'other.tab@example.com']]);
    });

    test('with no worker to answer at all, the check is made here instead', async () => {
      sendMessage.mockResolvedValue(undefined);
      otherTabWrites(vaultWith('other.tab@example.com'));

      // Still a check, not a blind write.
      const refused = await commitIdentityVaultIfUnchanged(vaultWith('mine@example.com'), emptyVaultData());
      expect(refused.committed).toBe(false);
      expect(pairs(stored())).toEqual([['[EMAIL_1]', 'other.tab@example.com']]);

      const base = stored();
      const next = cloneVaultData(base);
      upsertEntity(next, span('mine@example.com'), 2000);
      const written = await commitIdentityVaultIfUnchanged(next, base);
      expect(written.committed).toBe(true);
      expect(pairs(stored())).toEqual([
        ['[EMAIL_1]', 'other.tab@example.com'],
        ['[EMAIL_2]', 'mine@example.com'],
      ]);
    });

    test('an extension reloaded under the page is an error, not a reason to write locally', async () => {
      sendMessage.mockRejectedValue(new Error('Extension context invalidated.'));

      await expect(
        commitIdentityVaultIfUnchanged(vaultWith('mine@example.com'), emptyVaultData()),
      ).rejects.toThrow('Extension context invalidated');
      expect(chrome.storage.local.set).not.toHaveBeenCalled();
    });
  });
});

describe('transactIdentityVault', () => {
  test('reads, applies and writes when nobody else is writing', async () => {
    otherTabWrites(vaultWith('a@example.com'));
    const apply = jest.fn((latest: IdentityVaultData) => {
      const { record } = upsertEntity(latest, span('mine@example.com'), 2000);
      return { ok: true as const, vault: latest, value: record.placeholder };
    });

    const result = await transactIdentityVault(apply);

    expect(apply).toHaveBeenCalledTimes(1);
    expect(result.committed).toBe(true);
    expect(result.value).toBe('[EMAIL_2]');
    expect(result.vault && pairs(result.vault)).toEqual(pairs(stored()));
  });

  test('another tab writes between the read and the write: applied again on its vault, nothing lost, no placeholder shared', async () => {
    let attempts = 0;
    const result = await transactIdentityVault((latest) => {
      attempts += 1;
      // The other tab gets in after this context has read, before it writes.
      if (attempts === 1) otherTabWrites(vaultWith('other.tab@example.com'));
      const { record } = upsertEntity(latest, span('mine@example.com'), 2000);
      return { ok: true, vault: latest, value: record.placeholder };
    });

    expect(attempts).toBe(2);
    expect(result.committed).toBe(true);
    expect(result.value).toBe('[EMAIL_2]');
    expect(pairs(stored())).toEqual([
      ['[EMAIL_1]', 'other.tab@example.com'],
      ['[EMAIL_2]', 'mine@example.com'],
    ]);
    expect(stored().counters.EMAIL).toBe(2);
  });

  test('the vault handed to `apply` is a copy: a refused attempt leaves no trace', async () => {
    const seen: IdentityVaultData[] = [];
    let attempts = 0;

    await transactIdentityVault<void>((latest) => {
      attempts += 1;
      seen.push(cloneVaultData(latest));
      if (attempts === 1) otherTabWrites(vaultWith('other.tab@example.com'));
      upsertEntity(latest, span('mine@example.com'), 2000);
      return { ok: true, vault: latest, value: undefined };
    });

    expect(pairs(seen[0])).toEqual([]);
    // Not the first attempt's vault with `mine` already in it.
    expect(pairs(seen[1])).toEqual([['[EMAIL_1]', 'other.tab@example.com']]);
  });

  test('`apply` can decline: nothing is written', async () => {
    otherTabWrites(vaultWith('a@example.com'));

    const result = await transactIdentityVault((latest) => ({ ok: false, value: latest.records.length }));

    expect(result).toEqual({ committed: false, value: 1 });
    expect(chrome.storage.local.set).not.toHaveBeenCalled();
  });

  test('gives up after the allowed attempts and says it was a conflict', async () => {
    let attempts = 0;

    const result = await transactIdentityVault((latest) => {
      attempts += 1;
      // Storage moves under every single attempt.
      otherTabWrites(vaultWith(`tab-${attempts}@example.com`));
      upsertEntity(latest, span('mine@example.com'), 2000);
      return { ok: true, vault: latest, value: attempts };
    }, 3);

    expect(attempts).toBe(3);
    expect(result).toEqual({ committed: false, value: 3, conflict: true });
    expect(pairs(stored())).toEqual([['[EMAIL_1]', 'tab-3@example.com']]);
  });

  test('two transactions started together both land', async () => {
    const add = (text: string) => (latest: IdentityVaultData) => {
      upsertEntity(latest, span(text), 2000);
      return { ok: true as const, vault: latest, value: undefined };
    };

    const results = await Promise.all([
      transactIdentityVault(add('first@example.com')),
      transactIdentityVault(add('second@example.com')),
    ]);

    expect(results.map((result) => result.committed)).toEqual([true, true]);
    const final = await loadIdentityVault();
    expect(pairs(final).map(([, original]) => original).sort()).toEqual(['first@example.com', 'second@example.com']);
    expect(new Set(pairs(final).map(([placeholder]) => placeholder)).size).toBe(2);
    expect(final.counters.EMAIL).toBe(2);
  });
});

describe('mergeVaultChanges', () => {
  test('adds what a paste created to what another tab stored, and keeps both', () => {
    const base = vaultWith('known@example.com');
    const mine = cloneVaultData(base);
    upsertEntity(mine, span('mine@example.com'), 2000);
    const current = cloneVaultData(base);
    upsertEntity(current, span('Other Person', 'PERSON'), 2000);

    const merged = mergeVaultChanges(base, mine, current);

    expect(pairs(merged)).toEqual([
      ['[EMAIL_1]', 'known@example.com'],
      ['[PERSON_1]', 'Other Person'],
      ['[EMAIL_2]', 'mine@example.com'],
    ]);
    expect(merged.counters).toEqual({ EMAIL: 2, PERSON: 1 });
  });

  test('one identity stays one record when the two tabs gave it different tokens', () => {
    const base = emptyVaultData();
    const current = cloneVaultData(base);
    upsertEntity(current, span('Jane', 'PERSON'), 2000);
    const mine = cloneVaultData(base);
    upsertEntity(mine, span('Bob', 'PERSON'), 3000);
    upsertEntity(mine, span('Jane', 'PERSON'), 3000);

    const merged = mergeVaultChanges(base, mine, current);

    const janes = merged.records.filter((record) => record.normalizedKey === 'jane');
    expect(janes).toHaveLength(1);
    expect(janes[0].placeholder).toBe('[PERSON_1]');
    expect(janes[0].usageCount).toBe(2);
    expect(janes[0].lastSeenAt).toBe(3000);
    expect(pairs(merged)).toEqual([
      ['[PERSON_1]', 'Jane'],
      ['[PERSON_3]', 'Bob'],
    ]);
  });

  test('does not change the vaults it is given', () => {
    const base = vaultWith('known@example.com');
    const mine = cloneVaultData(base);
    upsertEntity(mine, span('mine@example.com'), 2000);
    const current = cloneVaultData(base);
    const before = [vaultFingerprint(base), vaultFingerprint(mine), vaultFingerprint(current)];

    mergeVaultChanges(base, mine, current);

    expect([vaultFingerprint(base), vaultFingerprint(mine), vaultFingerprint(current)]).toEqual(before);
  });

  test('counts a paste’s use of a known record on top of the other tab’s', () => {
    const base = vaultWith('known@example.com');
    const mine = cloneVaultData(base);
    upsertEntity(mine, span('known@example.com'), 5000);
    upsertEntity(mine, span('known@example.com'), 5000);
    const current = cloneVaultData(base);
    upsertEntity(current, span('known@example.com'), 4000);

    const merged = mergeVaultChanges(base, mine, current);

    expect(merged.records).toHaveLength(1);
    expect(merged.records[0].usageCount).toBe(4);
    expect(merged.records[0].lastSeenAt).toBe(5000);
  });

  test('keeps an edit made elsewhere to a record the paste only used', () => {
    const base = vaultWith('known@example.com');
    const mine = cloneVaultData(base);
    upsertEntity(mine, span('known@example.com'), 5000);
    const current = cloneVaultData(base);
    updateRecord(current, current.records[0].id, { notes: 'work address', pinned: true }, 4000);

    const merged = mergeVaultChanges(base, mine, current);

    expect(merged.records[0]).toEqual(expect.objectContaining({ notes: 'work address', pinned: true, usageCount: 2 }));
  });

  test('a record deleted elsewhere stays deleted', () => {
    const base = vaultWith('known@example.com', 'gone@example.com');
    const mine = cloneVaultData(base);
    upsertEntity(mine, span('gone@example.com'), 5000);
    const current = cloneVaultData(base);
    current.records = current.records.filter((record) => record.originalText !== 'gone@example.com');

    const merged = mergeVaultChanges(base, mine, current);

    expect(pairs(merged)).toEqual([['[EMAIL_1]', 'known@example.com']]);
  });

  test('leaves the counter above every placeholder in the result', () => {
    // Both sides created an identity from the same starting point: the
    // paste's is already on the page and cannot be renumbered.
    const base = emptyVaultData();
    const mine = vaultWith('mine@example.com');
    const current = vaultWith('a@example.com', 'b@example.com', 'c@example.com');
    current.counters.EMAIL = 1; // a counter that fell behind its records

    const merged = mergeVaultChanges(base, mine, current);

    expect(merged.records).toHaveLength(4);
    expect(merged.counters.EMAIL).toBe(4);
    // The next identity anywhere gets a number nobody holds.
    const { record } = upsertEntity(merged, span('next@example.com'), 9000);
    expect(record.placeholder).toBe('[EMAIL_5]');
  });

  test('two tabs that issued the same token to different identities end with one identity per token', () => {
    const base = emptyVaultData();
    const mine = vaultWith('mine@example.com');
    const current = vaultWith('theirs@example.com');
    expect(mine.records[0].placeholder).toBe(current.records[0].placeholder);

    const merged = mergeVaultChanges(base, mine, current);

    // The stored one keeps the token; the paste's identity gets a new number.
    expect(pairs(merged)).toEqual([
      ['[EMAIL_1]', 'theirs@example.com'],
      ['[EMAIL_2]', 'mine@example.com'],
    ]);
    const synthetics = merged.records.map((record) => record.syntheticValue);
    expect(new Set(synthetics).size).toBe(2);
    expect(merged.counters.EMAIL).toBe(2);
    const { record } = upsertEntity(merged, span('next@example.com'), 9000);
    expect(record.placeholder).toBe('[EMAIL_3]');
  });

  test('a clash is settled for every record the paste added, not only the first', () => {
    const base = emptyVaultData();
    const mine = vaultWith('m1@example.com', 'm2@example.com');
    const current = vaultWith('t1@example.com', 't2@example.com');

    const merged = mergeVaultChanges(base, mine, current);

    expect(pairs(merged)).toEqual([
      ['[EMAIL_1]', 't1@example.com'],
      ['[EMAIL_2]', 't2@example.com'],
      ['[EMAIL_3]', 'm1@example.com'],
      ['[EMAIL_4]', 'm2@example.com'],
    ]);
  });

  test('a token both tabs issued to the same identity becomes one record', () => {
    const base = emptyVaultData();
    const mine = vaultWith('same@example.com');
    mine.records[0].lastSeenAt = 7000;
    const current = vaultWith('same@example.com');

    const merged = mergeVaultChanges(base, mine, current);

    expect(pairs(merged)).toEqual([['[EMAIL_1]', 'same@example.com']]);
    expect(merged.records[0].id).toBe(current.records[0].id);
    expect(merged.records[0].usageCount).toBe(2);
    expect(merged.records[0].lastSeenAt).toBe(7000);
  });

  test('a synthetic value held by another identity is also a clash', () => {
    const base = emptyVaultData();
    const mine = vaultWith('mine@example.com');
    const current = vaultWith('theirs@example.com');
    // Same synthetic, different placeholder: still two identities on one token.
    current.records[0].placeholder = '[EMAIL_9]';
    current.counters.EMAIL = 9;

    const merged = mergeVaultChanges(base, mine, current);

    const tokens = merged.records.flatMap((record) => [record.placeholder, record.syntheticValue]);
    expect(new Set(tokens).size).toBe(tokens.length);
    expect(merged.records.find((record) => record.originalText === 'mine@example.com')?.placeholder).toBe('[EMAIL_10]');
  });
});
