import {
  byteLength,
  byteOffsetToStringIndex,
  byteOffsetsToStringIndices,
  createTextOffsetMapper,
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

describe('createTextOffsetMapper', () => {
  const samples = [
    '',
    'plain ascii',
    'Anna Müller lives in München.',
    '日本語のテキスト and ascii',
    'A😀B👩‍👩‍👧C',
    '😀',
    '😀😀',
    'mixed é 日 😀   end',
    // Two- and three-byte boundaries.
    '\u007f\u0080߿ࠀ￿',
    // Lone surrogates: TextEncoder writes each as the three bytes of U+FFFD.
    'lone \ud83d high and \ude00 low',
    '\ud83d',
    '\ude00',
    // Low before high is two lone surrogates, not a pair.
    '\ude00\ud83d',
    // High, then a full pair, then low.
    '\ud83d😀\ude00',
    'ends on a high surrogate \ud83d',
  ];

  test.each(samples)('stringIndexToByteOffset matches the helper at every index of %j', (text) => {
    const mapper = createTextOffsetMapper(text);
    const indices = [-Infinity, -5, -1, -0.5, 0.5, 1.9, NaN, Infinity];
    for (let index = 0; index <= text.length + 3; index++) indices.push(index);

    for (const index of indices) {
      expect([index, mapper.stringIndexToByteOffset(index)]).toEqual([
        index,
        stringIndexToByteOffset(text, index),
      ]);
    }
  });

  test.each(samples)('byteOffsetToStringIndex matches the helper at every offset of %j', (text) => {
    const mapper = createTextOffsetMapper(text);
    const offsets = [-Infinity, -5, -1, -0.5, NaN, Infinity];
    for (let offset = 0; offset <= byteLength(text) + 3; offset += 0.5) offsets.push(offset);

    for (const offset of offsets) {
      expect([offset, mapper.byteOffsetToStringIndex(offset)]).toEqual([
        offset,
        byteOffsetToStringIndex(text, offset),
      ]);
    }
  });

  test.each(samples)('sliceByByteOffsets matches the helper for every range of %j', (text) => {
    const mapper = createTextOffsetMapper(text);
    const total = byteLength(text);

    for (let start = -1; start <= total + 1; start++) {
      for (let end = -1; end <= total + 1; end++) {
        expect([start, end, mapper.sliceByByteOffsets(start, end)]).toEqual([
          start,
          end,
          sliceTextByByteOffsets(text, start, end),
        ]);
      }
    }
  });

  test('an offset inside an emoji moves past the whole emoji', () => {
    const mapper = createTextOffsetMapper('A😀B');

    expect(mapper.stringIndexToByteOffset(1)).toBe(1);
    expect(mapper.stringIndexToByteOffset(3)).toBe(5);
    for (const inside of [2, 3, 4, 5]) expect(mapper.byteOffsetToStringIndex(inside)).toBe(3);
    expect(mapper.sliceByByteOffsets(1, 5)).toBe('😀');
  });

  test('converts thousands of unsorted offsets in a megabyte of text', () => {
    const unit = 'Zoë Müller wrote to 日本 😀. ';
    const text = unit.repeat(Math.ceil(1_048_576 / unit.length));
    const total = byteLength(text);

    const startedAt = Date.now();
    const mapper = createTextOffsetMapper(text);
    const indices: number[] = [];
    for (let i = 0; i < 4000; i++) {
      // Scattered, not ascending.
      indices.push(mapper.byteOffsetToStringIndex((i * 7919 * 1009) % total));
    }
    const elapsedMs = Date.now() - startedAt;

    for (const probe of [0, 1, 1999, 3999]) {
      const offset = (probe * 7919 * 1009) % total;
      expect(indices[probe]).toBe(byteOffsetToStringIndex(text, offset));
      expect(mapper.stringIndexToByteOffset(indices[probe])).toBe(
        stringIndexToByteOffset(text, indices[probe]),
      );
    }
    expect(mapper.stringIndexToByteOffset(text.length)).toBe(total);
    // Converting each offset from the start of the text is several seconds.
    expect(elapsedMs).toBeLessThan(1000);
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
