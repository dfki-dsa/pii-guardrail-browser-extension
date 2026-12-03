import {
  byteLength,
  byteOffsetToStringIndex,
  byteOffsetsToStringIndices,
  sliceTextByByteOffsets,
  stringIndexToByteOffset,
} from '../../src/shared/text-offsets';

describe('text byte offset helpers', () => {
  test('round-trips UTF-8 byte offsets for non-ASCII entity spans', () => {
    const text = 'Anna Müller lives in München.';
    const startIndex = text.indexOf('Müller');
    const endIndex = startIndex + 'Müller'.length;
    const start = stringIndexToByteOffset(text, startIndex);
    const end = stringIndexToByteOffset(text, endIndex);

    expect(byteLength('Müller')).toBe(7);
    expect(start).toBe(new TextEncoder().encode(text.slice(0, startIndex)).length);
    expect(byteOffsetToStringIndex(text, start)).toBe(startIndex);
    expect(byteOffsetToStringIndex(text, end)).toBe(endIndex);
    expect(sliceTextByByteOffsets(text, start, end)).toBe('Müller');
  });

  test('clamps offsets that land outside or inside a multibyte character', () => {
    const text = 'A😀B';
    const emojiStart = stringIndexToByteOffset(text, 1);

    expect(byteOffsetToStringIndex(text, -1)).toBe(0);
    expect(byteOffsetToStringIndex(text, 999)).toBe(text.length);
    expect(byteOffsetToStringIndex(text, emojiStart + 1)).toBe(3);
  });
});

describe('byteOffsetsToStringIndices', () => {
  const samples = [
    '',
    'plain ascii',
    'Anna Müller lives in München.',
    '日本語のテキスト and ascii',
    'A😀B👩‍👩‍👧C',
    'mixed é 日 😀   end',
    // Lone surrogates: each counts as three bytes, as the single-offset helper has it.
    'lone \ud83d high and \ude00 low',
  ];

  test.each(samples)('agrees with byteOffsetToStringIndex at every offset of %j', (text) => {
    const offsets: number[] = [-5, -1];
    for (let offset = 0; offset <= byteLength(text) + 3; offset++) offsets.push(offset);

    expect(byteOffsetsToStringIndices(text, offsets)).toEqual(
      offsets.map((offset) => byteOffsetToStringIndex(text, offset)),
    );
  });

  test('accepts repeated offsets and returns one index per offset', () => {
    const text = 'aé😀z';
    const offsets = [0, 0, 1, 1, 3, 3, 7, 7, 8, 8];

    expect(byteOffsetsToStringIndices(text, offsets)).toEqual(
      offsets.map((offset) => byteOffsetToStringIndex(text, offset)),
    );
  });

  test('returns an empty list for no offsets', () => {
    expect(byteOffsetsToStringIndices('anything', [])).toEqual([]);
  });

  test('rejects offsets that go backwards', () => {
    expect(() => byteOffsetsToStringIndices('abcdef', [4, 2])).toThrow(RangeError);
  });

  test('converts thousands of offsets in a megabyte of text in one pass', () => {
    const unit = 'Zoë Müller wrote to 日本 😀. ';
    const text = unit.repeat(Math.ceil(1_048_576 / unit.length));
    const total = byteLength(text);
    const offsets: number[] = [];
    for (let i = 0; i < 4000; i++) offsets.push(Math.floor((total * i) / 4000));

    const startedAt = Date.now();
    const indices = byteOffsetsToStringIndices(text, offsets);
    const elapsedMs = Date.now() - startedAt;

    expect(indices).toHaveLength(4000);
    for (const probe of [0, 1, 1999, 3999]) {
      expect(indices[probe]).toBe(byteOffsetToStringIndex(text, offsets[probe]));
    }
    // One pass is a few milliseconds. Converting each offset from the start of
    // the text, 4,000 times over a megabyte, is several seconds.
    expect(elapsedMs).toBeLessThan(1000);
  });
});
