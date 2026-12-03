import { emptyVaultData, upsertEntity, vaultFingerprint, type IdentityVaultData } from '../../src/shared/identity-vault';
import type { CommitIdentityVaultResponse, PiiSpan } from '../../src/shared/message-types';

const VAULT_KEY = 'pg_identity_vault';

/**
 * The service worker is the one context every tab shares, so it is where a
 * vault write is checked against what storage holds. These tests send it the
 * commits two tabs would send.
 */
describe('background identity-vault commits', () => {
  let store: Record<string, unknown>;
  let messageListener:
    | ((message: unknown, sender: unknown, sendResponse: (response: unknown) => void) => boolean)
    | undefined;
  let storageSet: jest.Mock;

  function copy<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }

  function span(text: string): PiiSpan {
    return { start: 0, end: text.length, entity_type: 'EMAIL', score: 0.9, text, source: 'regex' };
  }

  function vaultWith(...texts: string[]): IdentityVaultData {
    const vault = emptyVaultData();
    for (const text of texts) upsertEntity(vault, span(text), 1000);
    return vault;
  }

  function pairs(vault: IdentityVaultData): Array<[string, string]> {
    return vault.records.map((record) => [record.placeholder, record.originalText]);
  }

  function stored(): IdentityVaultData {
    return copy(store[VAULT_KEY]) as IdentityVaultData;
  }

  async function importWorker(): Promise<void> {
    jest.resetModules();
    store = {};
    messageListener = undefined;
    storageSet = jest.fn(async (value: Record<string, unknown>) => {
      store = { ...store, ...copy(value) };
    });

    (globalThis as any).chrome = {
      storage: {
        local: {
          get: jest.fn(async (key: string) => (store[key] === undefined ? {} : { [key]: copy(store[key]) })),
          set: storageSet,
          remove: jest.fn(async (key: string) => {
            delete store[key];
          }),
        },
        onChanged: { addListener: jest.fn() },
      },
      runtime: {
        sendMessage: jest.fn().mockResolvedValue({}),
        onMessage: { addListener: jest.fn((listener) => { messageListener = listener; }) },
        onInstalled: { addListener: jest.fn() },
        onStartup: { addListener: jest.fn() },
        getURL: jest.fn((path: string) => `chrome-extension://test/${path}`),
      },
      offscreen: {
        hasDocument: jest.fn().mockResolvedValue(false),
        createDocument: jest.fn().mockResolvedValue(undefined),
        closeDocument: jest.fn().mockResolvedValue(undefined),
      },
      tabs: {
        query: jest.fn().mockResolvedValue([]),
        get: jest.fn(),
        create: jest.fn(),
        onActivated: { addListener: jest.fn() },
        onUpdated: { addListener: jest.fn() },
      },
      action: {
        setIcon: jest.fn(),
        setBadgeText: jest.fn(),
      },
    };

    await import('../../src/background/service-worker');
  }

  /** Send a commit the way a tab does, and wait for the worker's answer. */
  function commit(nextVault: IdentityVaultData, base: IdentityVaultData): Promise<CommitIdentityVaultResponse> {
    return new Promise((resolve, reject) => {
      const keptOpen = messageListener?.(
        {
          type: 'COMMIT_IDENTITY_VAULT',
          payload: { expectedFingerprint: vaultFingerprint(base), nextVault: copy(nextVault) },
        },
        {},
        (response) => resolve(response as CommitIdentityVaultResponse),
      );
      if (keptOpen !== true) reject(new Error('The worker did not take the message.'));
    });
  }

  test('writes the vault when storage holds what the sender started from', async () => {
    await importWorker();
    const base = vaultWith('known@example.com');
    store[VAULT_KEY] = copy(base);
    const next = copy(base);
    upsertEntity(next, span('mine@example.com'), 2000);

    const response = await commit(next, base);

    expect(response.type).toBe('COMMIT_IDENTITY_VAULT_RESULT');
    expect(response.payload.committed).toBe(true);
    expect(pairs(stored())).toEqual([
      ['[EMAIL_1]', 'known@example.com'],
      ['[EMAIL_2]', 'mine@example.com'],
    ]);
  });

  test('an empty storage is the empty vault', async () => {
    await importWorker();

    const response = await commit(vaultWith('mine@example.com'), emptyVaultData());

    expect(response.payload.committed).toBe(true);
    expect(pairs(stored())).toEqual([['[EMAIL_1]', 'mine@example.com']]);
  });

  test('refuses when storage has moved on: nothing is written and the sender is told what is there', async () => {
    await importWorker();
    const theirs = vaultWith('other.tab@example.com');
    store[VAULT_KEY] = copy(theirs);

    const response = await commit(vaultWith('mine@example.com'), emptyVaultData());

    expect(response.payload.committed).toBe(false);
    expect(response.payload.committed === false && pairs(response.payload.currentVault)).toEqual([
      ['[EMAIL_1]', 'other.tab@example.com'],
    ]);
    expect(storageSet).not.toHaveBeenCalled();
    expect(pairs(stored())).toEqual([['[EMAIL_1]', 'other.tab@example.com']]);
  });

  test('two tabs committing from the same vault at the same moment: one is written, the other is refused', async () => {
    await importWorker();
    const base = emptyVaultData();

    // Both messages arrive before either has been handled.
    const [a, b] = await Promise.all([
      commit(vaultWith('tab-a@example.com'), base),
      commit(vaultWith('tab-b@example.com'), base),
    ]);

    expect(a.payload.committed).toBe(true);
    expect(b.payload.committed).toBe(false);
    expect(b.payload.committed === false && pairs(b.payload.currentVault)).toEqual([['[EMAIL_1]', 'tab-a@example.com']]);
    // `[EMAIL_1]` belongs to one person.
    expect(pairs(stored())).toEqual([['[EMAIL_1]', 'tab-a@example.com']]);
    expect(storageSet).toHaveBeenCalledTimes(1);
  });

  test('the refused tab rebuilds on what it was handed and is then written', async () => {
    await importWorker();
    const base = emptyVaultData();
    const [, refused] = await Promise.all([
      commit(vaultWith('tab-a@example.com'), base),
      commit(vaultWith('tab-b@example.com'), base),
    ]);
    if (refused.payload.committed) throw new Error('expected a refusal');

    const current = refused.payload.currentVault;
    const rebuilt = copy(current);
    upsertEntity(rebuilt, span('tab-b@example.com'), 2000);
    const retry = await commit(rebuilt, current);

    expect(retry.payload.committed).toBe(true);
    expect(pairs(stored())).toEqual([
      ['[EMAIL_1]', 'tab-a@example.com'],
      ['[EMAIL_2]', 'tab-b@example.com'],
    ]);
  });

  test('a write that fails is reported and does not hold up the next commit', async () => {
    await importWorker();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    storageSet.mockRejectedValueOnce(new Error('quota exceeded'));
    const base = emptyVaultData();

    const [failed, next] = await Promise.all([
      commit(vaultWith('first@example.com'), base),
      commit(vaultWith('second@example.com'), base),
    ]);

    expect(failed).toEqual({ error: 'quota exceeded' });
    expect(next.payload.committed).toBe(true);
    expect(pairs(stored())).toEqual([['[EMAIL_1]', 'second@example.com']]);
    jest.restoreAllMocks();
  });
});
