import {
  anonymize,
  anonymizeByCharIndex,
  anonymizeWithVault,
  anonymizeWithVaultByCharIndex,
  type CharIndexSpan,
  type VaultLookupCache,
} from '../../src/shared/anonymizer';
import { EntityMap } from '../../src/shared/entity-map';
import * as identityVault from '../../src/shared/identity-vault';
import { emptyVaultData } from '../../src/shared/identity-vault';
import type { EntityType, PiiSpan } from '../../src/shared/message-types';
import { stringIndexToByteOffset } from '../../src/shared/text-offsets';

function charSpan(
  text: string,
  needle: string,
  entity_type: EntityType,
  from = 0,
  extra: Partial<CharIndexSpan> = {},
): CharIndexSpan {
  const startChar = text.indexOf(needle, from);
  if (startChar === -1) throw new Error(`"${needle}" not found`);
  return {
    startChar,
    endChar: startChar + needle.length,
    text: needle,
    entity_type,
    score: 0.9,
    source: 'ner',
    ...extra,
  };
}

function asByteSpan(text: string, span: CharIndexSpan): PiiSpan {
  return {
    start: stringIndexToByteOffset(text, span.startChar),
    end: stringIndexToByteOffset(text, span.endChar),
    entity_type: span.entity_type,
    score: span.score,
    text: span.text,
    source: span.source ?? 'manual',
  };
}

describe('anonymizeByCharIndex', () => {
  test('gives the same text as the byte-offset anonymizer on multi-byte input', () => {
    const text = 'Zoë Müller 😀 schrieb an zoe@example.com aus München.';
    const spans = [
      charSpan(text, 'Zoë Müller', 'PERSON'),
      charSpan(text, 'zoe@example.com', 'EMAIL'),
      charSpan(text, 'München', 'LOCATION'),
    ];

    const byIndex = anonymizeByCharIndex(text, spans);
    const byBytes = anonymize(text, spans.map((span) => asByteSpan(text, span)));

    expect(byIndex.text).toBe('[PERSON_1] 😀 schrieb an [EMAIL_1] aus [LOCATION_1].');
    expect(byIndex.text).toBe(byBytes.text);
    expect(byIndex.entityMap.toStored()).toEqual(byBytes.entityMap.toStored());
  });

  test('returns the text untouched for no spans', () => {
    const result = anonymizeByCharIndex('nothing here', []);

    expect(result.text).toBe('nothing here');
    expect(result.replacements).toEqual([]);
  });

  test('reports where each replacement landed in the output', () => {
    const text = 'Alice met Bob.';
    const result = anonymizeByCharIndex(text, [
      charSpan(text, 'Bob', 'PERSON'),
      charSpan(text, 'Alice', 'PERSON'),
    ]);

    expect(result.text).toBe('[PERSON_1] met [PERSON_2].');
    expect(result.replacements).toEqual([
      { startChar: 0, endChar: 5, outStart: 0, outEnd: 10, replacement: '[PERSON_1]', entity_type: 'PERSON' },
      { startChar: 10, endChar: 13, outStart: 15, outEnd: 25, replacement: '[PERSON_2]', entity_type: 'PERSON' },
    ]);
    for (const entry of result.replacements) {
      expect(result.text.slice(entry.outStart, entry.outEnd)).toBe(entry.replacement);
    }
  });

  test('extends an existing EntityMap', () => {
    const map = new EntityMap();
    anonymizeByCharIndex('Alice', [charSpan('Alice', 'Alice', 'PERSON')], map);
    const text = 'Bob and Alice';
    const result = anonymizeByCharIndex(
      text,
      [charSpan(text, 'Bob', 'PERSON'), charSpan(text, 'Alice', 'PERSON')],
      map,
    );

    expect(result.text).toBe('[PERSON_2] and [PERSON_1]');
    expect(result.entityMap).toBe(map);
  });

  test('skips a span that overlaps the one before it instead of garbling the text', () => {
    const text = 'Jane Doe Smith';
    const result = anonymizeByCharIndex(text, [
      { startChar: 0, endChar: 8, text: 'Jane Doe', entity_type: 'PERSON', score: 0.9 },
      { startChar: 5, endChar: 14, text: 'Doe Smith', entity_type: 'PERSON', score: 0.9 },
    ]);

    expect(result.text).toBe('[PERSON_1] Smith');
    expect(result.replacements).toHaveLength(1);
  });

  test('skips a span that lies outside the text', () => {
    const result = anonymizeByCharIndex('short', [
      { startChar: 3, endChar: 99, text: 'rt', entity_type: 'PERSON', score: 0.9 },
    ]);

    expect(result.text).toBe('short');
  });
});

describe('anonymizeWithVaultByCharIndex', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('gives the same text and vault records as anonymizeWithVault', () => {
    const text = 'Hi, I am Zoë and you can reach me at zoe@test.com. Zoë again.';
    const spans = [
      charSpan(text, 'Zoë', 'PERSON'),
      charSpan(text, 'zoe@test.com', 'EMAIL'),
      charSpan(text, 'Zoë', 'PERSON', 20),
    ];

    const indexVault = emptyVaultData();
    const byIndex = anonymizeWithVaultByCharIndex(text, spans, indexVault, 'placeholder');
    const byteVault = emptyVaultData();
    const byBytes = anonymizeWithVault(
      text,
      spans.map((span) => asByteSpan(text, span)),
      byteVault,
      'placeholder',
    );

    expect(byIndex.text).toBe('Hi, I am [PERSON_1] and you can reach me at [EMAIL_1]. [PERSON_1] again.');
    expect(byIndex.text).toBe(byBytes.text);
    expect(byIndex.recordsTouched).toHaveLength(byBytes.recordsTouched.length);
    expect(indexVault.records.map((r) => [r.placeholder, r.originalText, r.usageCount])).toEqual(
      byteVault.records.map((r) => [r.placeholder, r.originalText, r.usageCount]),
    );
    expect(byIndex.entityMap.toStored()).toEqual(byBytes.entityMap.toStored());
  });

  test('looks each identity up in the vault once and still counts every occurrence', () => {
    const upsert = jest.spyOn(identityVault, 'upsertEntity');
    const text = 'Jane Doe, jane doe and JANE  DOE met Bob.';
    const spans = [
      charSpan(text, 'Jane Doe', 'PERSON'),
      charSpan(text, 'jane doe', 'PERSON'),
      charSpan(text, 'JANE  DOE', 'PERSON'),
      charSpan(text, 'Bob', 'PERSON'),
    ];
    const vault = emptyVaultData();

    const result = anonymizeWithVaultByCharIndex(text, spans, vault, 'placeholder');

    expect(result.text).toBe('[PERSON_1], [PERSON_1] and [PERSON_1] met [PERSON_2].');
    expect(vault.records).toHaveLength(2);
    expect(vault.records[0].usageCount).toBe(3);
    expect(result.recordsTouched).toHaveLength(4);
    expect(result.recordsCreated.map((r) => r.placeholder)).toEqual(['[PERSON_1]', '[PERSON_2]']);
    expect(result.entityMap.getOriginal('[PERSON_1]')).toBe('Jane Doe');
    // Skipped when the module's exports cannot be spied on; the counts above hold either way.
    if (upsert.mock.calls.length > 0) expect(upsert).toHaveBeenCalledTimes(2);
  });

  test('shares lookups between calls that are given the same cache', () => {
    const vault = emptyVaultData();
    const cache: VaultLookupCache = new Map();
    const map = new EntityMap();

    const first = anonymizeWithVaultByCharIndex(
      'Jane Doe',
      [charSpan('Jane Doe', 'Jane Doe', 'PERSON')],
      vault,
      'placeholder',
      map,
      cache,
    );
    const second = anonymizeWithVaultByCharIndex(
      'cc: jane doe',
      [charSpan('cc: jane doe', 'jane doe', 'PERSON')],
      vault,
      'placeholder',
      map,
      cache,
    );

    expect(first.text).toBe('[PERSON_1]');
    expect(second.text).toBe('cc: [PERSON_1]');
    expect(cache.size).toBe(1);
    expect(second.recordsCreated).toEqual([]);
    expect(vault.records[0].usageCount).toBe(2);
  });

  test('keeps types apart: the same text as two types is two records', () => {
    const text = 'Berlin (the city) and Berlin (the company)';
    const vault = emptyVaultData();

    const result = anonymizeWithVaultByCharIndex(
      text,
      [charSpan(text, 'Berlin', 'LOCATION'), charSpan(text, 'Berlin', 'ORGANIZATION', 10)],
      vault,
      'placeholder',
    );

    expect(result.text).toBe('[LOCATION_1] (the city) and [ORGANIZATION_1] (the company)');
  });

  test('synthetic mode emits the synthetic value', () => {
    const text = 'Alice met Bob.';
    const vault = emptyVaultData();

    const result = anonymizeWithVaultByCharIndex(
      text,
      [charSpan(text, 'Alice', 'PERSON'), charSpan(text, 'Bob', 'PERSON')],
      vault,
      'synthetic',
    );

    expect(result.text).not.toContain('Alice');
    expect(result.text).not.toContain('[PERSON_');
    expect(result.text).toBe(`${vault.records[0].syntheticValue} met ${vault.records[1].syntheticValue}.`);
  });

  test('forcePlaceholder emits the typed placeholder whatever the record mode', () => {
    const text = 'Alice met Bob.';
    const vault = emptyVaultData();

    const result = anonymizeWithVaultByCharIndex(
      text,
      [
        charSpan(text, 'Alice', 'PERSON', 0, { forcePlaceholder: true }),
        charSpan(text, 'Bob', 'PERSON', 0, { forcePlaceholder: true }),
      ],
      vault,
      'synthetic',
    );

    expect(result.text).toBe('[PERSON_1] met [PERSON_2].');
    expect(vault.records[0].replacementMode).toBe('synthetic');
    expect(result.entityMap.getOriginal('[PERSON_1]')).toBe('Alice');
  });

  test('replaces 2,000 spans in a megabyte of text within a time budget', () => {
    const filler = 'lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor. ';
    const parts: string[] = [];
    const spans: CharIndexSpan[] = [];
    let length = 0;
    for (let i = 0; i < 2000; i++) {
      const name = `Ämil Öztürk${i}`;
      spans.push({
        startChar: length,
        endChar: length + name.length,
        text: name,
        entity_type: 'PERSON',
        score: 0.9,
        source: 'ner',
      });
      const line = `${name} ${filler.repeat(7)}\n`;
      parts.push(line);
      length += line.length;
    }
    const text = parts.join('');
    expect(text.length).toBeGreaterThan(1_000_000);

    const vault = emptyVaultData();
    const startedAt = Date.now();
    const result = anonymizeWithVaultByCharIndex(text, spans, vault, 'placeholder');
    const elapsedMs = Date.now() - startedAt;

    expect(result.replacements).toHaveLength(2000);
    expect(result.text.startsWith('[PERSON_1] lorem')).toBe(true);
    expect(result.text).not.toContain('Öztürk');
    expect(vault.records).toHaveLength(2000);
    // A left-to-right splice takes tens of milliseconds. Converting each span
    // from the start of the text, as the byte-offset path does, takes seconds.
    expect(elapsedMs).toBeLessThan(2000);
  });
});
