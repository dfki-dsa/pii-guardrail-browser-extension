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

/** Offset conversions for one text, each matching the helper of the same name. */
export interface TextOffsetMapper {
  stringIndexToByteOffset(stringIndex: number): number;
  byteOffsetToStringIndex(byteOffset: number): number;
  sliceByByteOffsets(start: number, end: number): string;
}

/**
 * Index a text once so that later conversions do not rescan it.
 *
 * Building costs O(n); after that `stringIndexToByteOffset` is O(1) and
 * `byteOffsetToStringIndex` is O(log n), where the helpers above cost O(n) per
 * call. Results equal theirs for every input, including negative and
 * out-of-range values, offsets inside a multi-byte character, and lone
 * surrogates. Use it when the offsets to convert are not sorted; for a sorted
 * batch `byteOffsetsToStringIndices` needs no table.
 */
export function createTextOffsetMapper(text: string): TextOffsetMapper {
  const length = text.length;
  // prefixBytes[i] is the UTF-8 length of text.slice(0, i).
  const prefixBytes = new Uint32Array(length + 1);

  let bytes = 0;
  for (let i = 0; i < length; i++) {
    const unit = text.charCodeAt(i);
    if (unit <= 0x7f) {
      bytes += 1;
    } else if (unit <= 0x7ff) {
      bytes += 2;
    } else if (
      unit >= 0xd800 &&
      unit <= 0xdbff &&
      i + 1 < length &&
      text.charCodeAt(i + 1) >= 0xdc00 &&
      text.charCodeAt(i + 1) <= 0xdfff
    ) {
      // A slice ending inside the pair ends in a lone surrogate, which
      // TextEncoder writes as the three bytes of U+FFFD.
      prefixBytes[i + 1] = bytes + 3;
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
    prefixBytes[i + 1] = bytes;
  }
  const totalBytes = bytes;

  const stringIndexToByteOffset = (stringIndex: number): number => {
    if (!(stringIndex > 0)) return 0;
    if (stringIndex >= length) return totalBytes;
    return prefixBytes[Math.trunc(stringIndex)];
  };

  const byteOffsetToStringIndex = (byteOffset: number): number => {
    if (byteOffset <= 0) return 0;
    if (!(byteOffset < totalBytes)) return length;

    // First index whose prefix reaches byteOffset.
    let low = 0;
    let high = length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (prefixBytes[middle] < byteOffset) low = middle + 1;
      else high = middle;
    }

    // Never stop between the two halves of a surrogate pair.
    const unit = text.charCodeAt(low);
    const previous = text.charCodeAt(low - 1);
    return unit >= 0xdc00 && unit <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff
      ? low + 1
      : low;
  };

  return {
    stringIndexToByteOffset,
    byteOffsetToStringIndex,
    sliceByByteOffsets: (start, end) =>
      text.slice(byteOffsetToStringIndex(start), byteOffsetToStringIndex(end)),
  };
}
