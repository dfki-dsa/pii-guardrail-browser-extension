import { TabLedger } from '../../src/content/tab-ledger';
import { clashingTokens, vaultReplacementMeanings } from '../../src/content/token-clash';
import { anonymizeWithVault } from '../../src/shared/anonymizer';
import { EntityMap } from '../../src/shared/entity-map';
import {
  cloneVaultData,
  emptyVaultData,
  mergeVaultChanges,
  updateRecord,
  vaultFingerprint,
  type IdentityVaultData,
} from '../../src/shared/identity-vault';
import type { PiiSpan } from '../../src/shared/message-types';

const ANNA = 'anna@example.com';
const BOB = 'bob@example.com';

function emailIn(text: string, value: string): PiiSpan {
  const start = text.indexOf(value);
  return { start, end: start + value.length, entity_type: 'EMAIL', score: 0.95, text: value, source: 'regex' };
}

/** One tab: its copy of the vault, its conversation map and its ledger. */
class Tab {
  vault: IdentityVaultData;
  map = new EntityMap();
  ledger = new TabLedger();

  constructor(vault: IdentityVaultData) {
    this.vault = cloneVaultData(vault);
  }

  /** What `anonymizeApproved` does in the content script, clash check included. */
  paste(text: string, values: string[]): string | null {
    const spans = values.map((value) => emailIn(text, value));
    const clashing = clashingTokens(
      vaultReplacementMeanings(text, spans, this.vault, 'placeholder'),
      (token) => [this.ledger.original(token)],
    );
    if (clashing.length > 0) return null;

    const result = anonymizeWithVault(text, spans, cloneVaultData(this.vault), 'placeholder', this.map);
    this.map = result.entityMap;
    this.vault = result.vaultData;
    for (const [token] of this.map.entries()) {
      if (result.text.includes(token)) this.ledger.note(token, this.map.getOriginal(token));
    }
    return result.text;
  }
}

/** Two tabs issue `[EMAIL_1]` from the same vault; tab B's save lands first. */
function afterBothIssuedEmail1(): { a: Tab; stored: IdentityVaultData } {
  const base = emptyVaultData();
  const a = new Tab(base);
  const b = new Tab(base);
  expect(a.paste(`Write to ${ANNA}.`, [ANNA])).toBe('Write to [EMAIL_1].');
  expect(b.paste(`Write to ${BOB}.`, [BOB])).toBe('Write to [EMAIL_1].');

  const stored = mergeVaultChanges(base, a.vault, b.vault);
  expect(stored.records.map((record) => [record.placeholder, record.originalText])).toEqual([
    ['[EMAIL_1]', BOB],
    ['[EMAIL_2]', ANNA],
  ]);
  // Tab A adopts what storage holds once its save has settled.
  a.vault = cloneVaultData(stored);
  return { a, stored };
}

describe('clashingTokens', () => {
  test('a token the page uses for another value clashes', () => {
    const meanings = new Map([['[EMAIL_1]', BOB]]);

    expect(clashingTokens(meanings, () => [ANNA])).toEqual(['[EMAIL_1]']);
    expect(clashingTokens(meanings, () => [undefined, ANNA])).toEqual(['[EMAIL_1]']);
  });

  test('a token the page does not use, or uses for the same value, does not', () => {
    const meanings = new Map([['[EMAIL_1]', BOB]]);

    expect(clashingTokens(meanings, () => [])).toEqual([]);
    expect(clashingTokens(meanings, () => [undefined])).toEqual([]);
    expect(clashingTokens(meanings, () => [BOB, BOB])).toEqual([]);
    // The vault tells identities apart without case or spacing.
    expect(clashingTokens(meanings, () => ['  BOB@Example.com '])).toEqual([]);
  });

  test('only the clashing tokens are named', () => {
    const meanings = new Map([
      ['[EMAIL_1]', BOB],
      ['[EMAIL_3]', 'cara@example.com'],
    ]);

    expect(clashingTokens(meanings, (token) => (token === '[EMAIL_1]' ? [ANNA] : []))).toEqual(['[EMAIL_1]']);
  });
});

describe('vaultReplacementMeanings', () => {
  test('says what a paste would emit, for known and new identities, and changes nothing', () => {
    const { stored } = afterBothIssuedEmail1();
    const before = vaultFingerprint(stored);
    const text = `Copy ${BOB} and cara@example.com.`;

    const meanings = vaultReplacementMeanings(
      text,
      [emailIn(text, BOB), emailIn(text, 'cara@example.com')],
      stored,
      'placeholder',
    );

    expect([...meanings]).toEqual([
      ['[EMAIL_1]', BOB],
      ['[EMAIL_3]', 'cara@example.com'],
    ]);
    expect(vaultFingerprint(stored)).toBe(before);
  });

  test('names the synthetic value when that is what the record emits', () => {
    const vault = emptyVaultData();
    const text = `Write to ${BOB}.`;
    const first = anonymizeWithVault(text, [emailIn(text, BOB)], vault, 'placeholder', new EntityMap());
    const record = first.vaultData.records[0];
    expect(record.syntheticValue).not.toBe('');
    updateRecord(first.vaultData, record.id, { replacementMode: 'synthetic' });

    const meanings = vaultReplacementMeanings(text, [emailIn(text, BOB)], first.vaultData, 'placeholder');

    expect([...meanings]).toEqual([[record.syntheticValue, BOB]]);
  });
});

describe('a paste of the value another tab holds this tab’s token for', () => {
  test('is held back, and what the page’s earlier text means is untouched', () => {
    const { a } = afterBothIssuedEmail1();
    const mapBefore = a.map.toStored();
    const vaultBefore = vaultFingerprint(a.vault);

    expect(a.paste(`And copy ${BOB}.`, [BOB])).toBeNull();

    expect(a.ledger.original('[EMAIL_1]')).toBe(ANNA);
    expect(a.map.toStored()).toEqual(mapBefore);
    expect(vaultFingerprint(a.vault)).toBe(vaultBefore);
  });

  test('without the check the earlier text would restore to the other value', () => {
    // What this guards against, played out on the same state.
    const { a } = afterBothIssuedEmail1();
    const text = `And copy ${BOB}.`;
    const result = anonymizeWithVault(text, [emailIn(text, BOB)], cloneVaultData(a.vault), 'placeholder', a.map);

    expect(result.text).toBe('And copy [EMAIL_1].');
    expect(result.entityMap.getOriginal('[EMAIL_1]')).toBe(BOB);
  });

  test('this tab’s own value goes in under its new token', () => {
    const { a } = afterBothIssuedEmail1();

    expect(a.paste(`Again ${ANNA}.`, [ANNA])).toBe('Again [EMAIL_2].');
    expect(a.ledger.original('[EMAIL_1]')).toBe(ANNA);
    expect(a.ledger.original('[EMAIL_2]')).toBe(ANNA);
  });

  test('a tab that never used the token pastes the value as usual', () => {
    const { stored } = afterBothIssuedEmail1();
    const fresh = new Tab(stored);

    expect(fresh.paste(`Copy ${BOB}.`, [BOB])).toBe('Copy [EMAIL_1].');
  });

  test('one clashing value holds the whole paste back', () => {
    const { a } = afterBothIssuedEmail1();

    expect(a.paste(`Copy ${BOB} and cara@example.com.`, [BOB, 'cara@example.com'])).toBeNull();
    expect(a.vault.records).toHaveLength(2);
  });
});
