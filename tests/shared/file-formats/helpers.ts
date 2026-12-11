import { isSelectedByDefault } from '../../../src/shared/file-formats/projection';
import type { Segment, SegmentSpan } from '../../../src/shared/file-formats/types';
import type {
  DetectPiiFn,
  WindowDetection,
} from '../../../src/shared/file-formats/window-scanner';
import type { DetectionSource, EntityType, PiiSpan } from '../../../src/shared/message-types';
import { stringIndexToByteOffset } from '../../../src/shared/text-offsets';

/** A span over the first occurrence of `needle` in one segment, as a scan would report it. */
export function spanIn(
  segments: readonly Segment[],
  segmentIndex: number,
  needle: string,
  entity_type: EntityType,
  options: { source?: DetectionSource; from?: number; score?: number } = {},
): SegmentSpan {
  const segment = segments[segmentIndex];
  if (!segment) throw new Error(`No segment ${segmentIndex}`);
  const haystack = segment.scanValue ?? segment.value;
  const startChar = haystack.indexOf(needle, options.from ?? 0);
  if (startChar === -1) throw new Error(`"${needle}" not found in segment ${segmentIndex}`);
  const source = options.source ?? 'ner';
  return {
    segmentIndex,
    startChar,
    endChar: startChar + needle.length,
    text: needle,
    entity_type,
    score: options.score ?? 0.9,
    source,
    role: segment.role,
    ...(segment.valueKind ? { valueKind: segment.valueKind } : {}),
    selectedByDefault: isSelectedByDefault(segment, source),
  };
}

export interface FakeRule {
  pattern: RegExp;
  entity_type: EntityType;
  source?: DetectionSource;
  score?: number;
}

export interface FakeDetector extends DetectPiiFn {
  /** The text of every window requested, in order. */
  windows: string[];
  /** The most requests that were ever in flight together. */
  maxInFlight: number;
}

/**
 * A stand-in for the detection pipeline: reports every regex match in the
 * window as a span in UTF-8 byte offsets, the way `PII_RESULT` carries them.
 */
export function fakeDetector(
  rules: readonly FakeRule[],
  overrides: (windowIndex: number) => Partial<WindowDetection> | undefined = () => undefined,
): FakeDetector {
  let inFlight = 0;

  const detect: FakeDetector = (async (text: string): Promise<WindowDetection> => {
    const windowIndex = detect.windows.length;
    detect.windows.push(text);
    inFlight++;
    detect.maxInFlight = Math.max(detect.maxInFlight, inFlight);
    await Promise.resolve();

    const spans: PiiSpan[] = [];
    for (const rule of rules) {
      const flags = rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`;
      for (const match of text.matchAll(new RegExp(rule.pattern.source, flags))) {
        const startIndex = match.index ?? 0;
        spans.push({
          start: stringIndexToByteOffset(text, startIndex),
          end: stringIndexToByteOffset(text, startIndex + match[0].length),
          entity_type: rule.entity_type,
          score: rule.score ?? 0.9,
          text: match[0],
          source: rule.source ?? 'ner',
        });
      }
    }

    inFlight--;
    return { spans, nerParticipated: true, ...overrides(windowIndex) };
  }) as FakeDetector;

  detect.windows = [];
  detect.maxInFlight = 0;
  return detect;
}
