import { TabLedger } from '../../src/content/tab-ledger';
import { EntityMap } from '../../src/shared/entity-map';
import { buildConversationScope } from '../../src/shared/conversation-scope';
import { emptyVaultData, mergeVaultChanges, upsertEntity } from '../../src/shared/identity-vault';
import type { PiiSpan } from '../../src/shared/message-types';

function email(text: string): PiiSpan {
  return { start: 0, end: text.length, entity_type: 'EMAIL', score: 0.9, text, source: 'regex' };
}

describe('TabLedger', () => {
  test('lists only what this session emitted', () => {
    const ledger = new TabLedger();
    ledger.note('[PERSON_1]', 'Ada');

    expect(ledger.entries({ '[PERSON_1]': 'Ada', '[PERSON_2]': 'another tab’s draft' })).toEqual({
      '[PERSON_1]': 'Ada',
    });
    expect(ledger.tokens()).toEqual(['[PERSON_1]']);
    expect(ledger.size).toBe(1);
  });

  test('a token noted without an original is answered by the map', () => {
    const ledger = new TabLedger();
    ledger.note('[PERSON_1]', undefined);

    expect(ledger.entries({ '[PERSON_1]': 'Ada' })).toEqual({ '[PERSON_1]': 'Ada' });
    expect(ledger.entries({})).toEqual({});
  });

  test('noting a token again without an original keeps the one on record', () => {
    const ledger = new TabLedger();
    ledger.note('[PERSON_1]', 'Ada');
    ledger.note('[PERSON_1]', undefined);

    expect(ledger.entries({})).toEqual({ '[PERSON_1]': 'Ada' });
  });

  test('answers what a token stood for when it was emitted, whatever the map says now', () => {
    const ledger = new TabLedger();
    ledger.note('[EMAIL_1]', 'ada@example.com');
    ledger.note('[EMAIL_2]', undefined);

    expect(ledger.original('[EMAIL_1]')).toBe('ada@example.com');
    expect(ledger.original('[EMAIL_2]')).toBeUndefined();
    expect(ledger.original('[EMAIL_3]')).toBeUndefined();
  });

  test('clear forgets everything', () => {
    const ledger = new TabLedger();
    ledger.note('[PERSON_1]', 'Ada');
    ledger.clear();

    expect(ledger.size).toBe(0);
    expect(ledger.has('[PERSON_1]')).toBe(false);
    expect(ledger.entries({ '[PERSON_1]': 'Ada' })).toEqual({});
  });

  test('a token the vault renumbered still restores what this tab pasted it for', () => {
    // Two tabs start from the same empty vault and each issue [EMAIL_1].
    const base = emptyVaultData();
    const mine = emptyVaultData();
    upsertEntity(mine, email('mine@example.com'), 1000);
    const theirs = emptyVaultData();
    upsertEntity(theirs, email('theirs@example.com'), 1000);

    // This tab pasted first, with [EMAIL_1] standing for its own address.
    const entityMap = new EntityMap();
    const ledger = new TabLedger();
    entityMap.addExternal('[EMAIL_1]', 'mine@example.com');
    ledger.note('[EMAIL_1]', entityMap.getOriginal('[EMAIL_1]'));

    // The other tab's save landed first; this tab's record is renumbered.
    const vault = mergeVaultChanges(base, mine, theirs);
    const renumbered = vault.records.find((record) => record.originalText === 'mine@example.com')!;
    expect(renumbered.placeholder).toBe('[EMAIL_2]');

    // Pasting the same address again moves the map to the new token.
    entityMap.addExternal(renumbered.placeholder, 'mine@example.com');
    ledger.note(renumbered.placeholder, entityMap.getOriginal(renumbered.placeholder));
    expect(entityMap.getOriginal('[EMAIL_1]')).toBeUndefined();

    const scope = buildConversationScope({
      recordTokens: ledger.tokens(),
      recordOriginals: {},
      ledger: ledger.entries(entityMap.toStored()),
      observed: [],
      vault,
      vaultEnabled: true,
    });

    expect(scope.resolve('reply to [EMAIL_1] and [EMAIL_2]').deAnonText).toBe(
      'reply to mine@example.com and mine@example.com',
    );
  });
});
