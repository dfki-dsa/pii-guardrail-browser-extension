const encoder = new TextEncoder();

export function byteLength(text: string): number {
  return encoder.encode(text).length;
}

export function stringIndexToByteOffset(text: string, stringIndex: number): number {
  return byteLength(text.slice(0, Math.max(0, stringIndex)));
}

export function byteOffsetToStringIndex(text: string, byteOffset: number): number {
  if (byteOffset <= 0) return 0;

  let bytesSeen = 0;
  let stringIndex = 0;

  for (const char of text) {
    if (bytesSeen === byteOffset) return stringIndex;

    const codePoint = char.codePointAt(0)!;
    const charByteLength =
      codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;

    bytesSeen += charByteLength;
    stringIndex += char.length;

    if (bytesSeen >= byteOffset) return stringIndex;
  }

  return text.length;
}

/**
 * Convert many UTF-8 byte offsets to string indices in one forward pass.
 *
 * `sortedByteOffsets` must be non-decreasing. Each result equals
 * `byteOffsetToStringIndex(text, offset)` for the same offset — including the
 * clamping of negative offsets, offsets past the end, and offsets that land
 * inside a multi-byte character — but the whole batch costs O(n + k) where
 * calling the single-offset helper k times costs O(n·k).
 */
export function byteOffsetsToStringIndices(
  text: string,
  sortedByteOffsets: readonly number[],
): number[] {
  const count = sortedByteOffsets.length;
  const result = new Array<number>(count);
  const length = text.length;

  let next = 0;
  let previous = Number.NEGATIVE_INFINITY;
  const take = (): number => {
    const offset = sortedByteOffsets[next];
    if (offset < previous) {
      throw new RangeError('byteOffsetsToStringIndices requires non-decreasing offsets');
    }
    previous = offset;
    return offset;
  };

  while (next < count && take() <= 0) result[next++] = 0;

  let bytesSeen = 0;
  let stringIndex = 0;

  while (next < count && stringIndex < length) {
    const unit = text.charCodeAt(stringIndex);
    if (unit <= 0x7f) {
      bytesSeen += 1;
      stringIndex += 1;
    } else if (unit <= 0x7ff) {
      bytesSeen += 2;
      stringIndex += 1;
    } else if (
      unit >= 0xd800 &&
      unit <= 0xdbff &&
      stringIndex + 1 < length &&
      text.charCodeAt(stringIndex + 1) >= 0xdc00 &&
      text.charCodeAt(stringIndex + 1) <= 0xdfff
    ) {
      bytesSeen += 4;
      stringIndex += 2;
    } else {
      bytesSeen += 3;
      stringIndex += 1;
    }

    while (next < count && take() <= bytesSeen) result[next++] = stringIndex;
  }

  while (next < count) {
    take();
    result[next++] = length;
  }

  return result;
}

export function sliceTextByByteOffsets(text: string, start: number, end: number): string {
  return text.slice(byteOffsetToStringIndex(text, start), byteOffsetToStringIndex(text, end));
}
