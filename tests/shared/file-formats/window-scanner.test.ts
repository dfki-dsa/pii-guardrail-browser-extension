import { DEFAULT_SETTINGS } from '../../../src/shared/constants';
import { emptyVaultData } from '../../../src/shared/identity-vault';
import {
  DEFAULT_MAX_WINDOW_CHARS,
  MIN_WINDOW_OVERLAP_CHARS,
  buildProjection,
  filterWindowSpans,
  mergeWindowSpans,
  parseDocument,
  planWindows,
  sanitizeDocument,
  scanDocument,
  scanSegmentsFor,
  windowSpansToIndices,
  type ProjectionSpan,
  type ScanDocumentResult,
  type ScanProgress,
  type ScanSettings,
  type SegmentSpan,
} from '../../../src/shared/file-formats';
import type { AllowlistEntry, BlocklistEntry, EntityType, PiiSpan } from '../../../src/shared/message-types';
import { stringIndexToByteOffset } from '../../../src/shared/text-offsets';
import { fakeDetector } from './helpers';

const SETTINGS: ScanSettings = DEFAULT_SETTINGS;

function settingsWith(overrides: Partial<ScanSettings>): ScanSettings {
  return { ...DEFAULT_SETTINGS, ...overrides };
}

function allow(pattern: string): AllowlistEntry {
  return { pattern, scope: 'any', addedAt: 0, source: 'manual' };
}

function block(pattern: string, scope: BlocklistEntry['scope'] = 'any'): BlocklistEntry {
  return { pattern, scope, addedAt: 0, source: 'manual' };
}

function okSpans(result: ScanDocumentResult): SegmentSpan[] {
  if (result.status !== 'ok') throw new Error(`scan ended with ${result.status}`);
  return result.spans;
}

function countOf(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function pspan(
  startChar: number,
  endChar: number,
  text: string,
  entity_type: EntityType = 'PERSON',
  extra: Partial<ProjectionSpan> = {},
): ProjectionSpan {
  return { startChar, endChar, text, entity_type, score: 0.9, source: 'ner', ...extra };
}

/** Lines of prose, each naming one person, long enough to need several windows. */
function proseWithNames(lines: number, name = 'Jane Doe'): string {
  const out: string[] = [];
  for (let i = 0; i < lines; i++) {
    out.push(`Line ${i}: we spoke with ${name} about the quarterly figures and next steps.`);
  }
  return `${out.join('\n')}\n`;
}

describe('planWindows', () => {
  test('a short document is one window', () => {
    const projection = buildProjection(parseDocument('txt', 'short text').segments);

    expect(planWindows(projection, SETTINGS).windows).toEqual([
      { start: 0, end: 10, ownedUntil: 10, ownedFrom: 0, previousCut: 0 },
    ]);
  });

  test('nothing to scan is no windows', () => {
    expect(planWindows(buildProjection([]), SETTINGS).windows).toEqual([]);
  });

  test('the default window is 16 KB of projection', () => {
    expect(DEFAULT_MAX_WINDOW_CHARS).toBe(16_384);
    expect(planWindows(buildProjection([]), SETTINGS).maxWindowChars).toBe(16_384);
  });

  test('structured windows end on segment boundaries and do not overlap', () => {
    const rowCount = 400;
    const csv = `id,name,city\n${Array.from({ length: rowCount }, (_, i) => `${i},Person ${i},City ${i}`).join('\n')}\n`;
    const doc = parseDocument('csv', csv);
    const projection = buildProjection(doc.segments);
    const { windows, maxWindowChars } = planWindows(projection, SETTINGS, 1024);
    const pieceStarts = new Set(projection.pieces.map((piece) => piece.start));

    expect(windows.length).toBeGreaterThan(3);
    expect(windows[0].start).toBe(0);
    expect(windows[windows.length - 1].end).toBe(projection.text.length);
    for (let i = 0; i < windows.length; i++) {
      expect(windows[i].end - windows[i].start).toBeLessThanOrEqual(maxWindowChars);
      if (i > 0) {
        expect(windows[i].start).toBe(windows[i - 1].end);
        expect(pieceStarts.has(windows[i].start)).toBe(true);
      }
      // No overlap, so every span a window reports is its own.
      expect(windows[i].ownedUntil).toBe(windows[i].end);
      expect(windows[i].ownedFrom).toBe(windows[i].start);
    }
  });

  test('prose windows end on line breaks, overlap, and cover the whole text', () => {
    const text = proseWithNames(120);
    const projection = buildProjection(parseDocument('txt', text).segments);
    const { windows, maxWindowChars, overlapChars } = planWindows(projection, SETTINGS, 1024);

    expect(overlapChars).toBe(MIN_WINDOW_OVERLAP_CHARS);
    expect(windows.length).toBeGreaterThan(3);
    expect(windows[0].start).toBe(0);
    expect(windows[windows.length - 1].end).toBe(text.length);
    for (let i = 0; i < windows.length; i++) {
      expect(windows[i].end - windows[i].start).toBeLessThanOrEqual(maxWindowChars);
      if (i === 0) continue;
      const previous = windows[i - 1];
      // Cut after a line break; the next window starts at least the overlap earlier.
      expect(text.charAt(previous.end - 1)).toBe('\n');
      expect(previous.end - windows[i].start).toBeGreaterThanOrEqual(overlapChars);
      expect(windows[i].start).toBeGreaterThan(previous.start);
      // Between them the two windows own every position exactly once or both.
      expect(windows[i].ownedFrom).toBeLessThanOrEqual(previous.ownedUntil);
      expect(windows[i].previousCut).toBe(previous.end);
    }
  });

  test('the overlap grows with the longest allowlist or blocklist pattern', () => {
    const text = proseWithNames(400);
    const projection = buildProjection(parseDocument('txt', text).segments);
    const longPhrase = 'x'.repeat(300);

    const fromAllow = planWindows(projection, settingsWith({ allowlist: [allow(longPhrase)] }), 1024);
    const fromBlock = planWindows(projection, settingsWith({ blocklist: [block(longPhrase)] }), 1024);

    for (const plan of [fromAllow, fromBlock]) {
      expect(plan.overlapChars).toBeGreaterThanOrEqual(Math.max(256, longPhrase.length + 64));
      // The window grows to keep room for the overlap rather than shrinking it.
      expect(plan.maxWindowChars).toBeGreaterThanOrEqual(4 * plan.overlapChars);
      for (let i = 1; i < plan.windows.length; i++) {
        expect(plan.windows[i].start).toBeGreaterThan(plan.windows[i - 1].start);
        expect(plan.windows[i - 1].end - plan.windows[i].start).toBeGreaterThanOrEqual(plan.overlapChars);
      }
    }
  });

  test('a single enormous cell inside a table is cut like prose', () => {
    const cell = proseWithNames(60).replace(/\n/g, ' ');
    const doc = parseDocument('csv', `id,note\n1,"${cell}"\n2,short\n`);
    const projection = buildProjection(doc.segments);
    const { windows } = planWindows(projection, SETTINGS, 1024);

    expect(windows.length).toBeGreaterThan(2);
    expect(windows[windows.length - 1].end).toBe(projection.text.length);
    for (let i = 1; i < windows.length; i++) {
      expect(windows[i].start).toBeLessThanOrEqual(windows[i - 1].end);
      expect(windows[i].start).toBeGreaterThan(windows[i - 1].start);
    }
  });

  test('a window never starts or ends inside a surrogate pair', () => {
    const text = '😀'.repeat(4000);
    const projection = buildProjection(parseDocument('txt', text).segments);
    const { windows } = planWindows(projection, SETTINGS, 1024);

    expect(windows.length).toBeGreaterThan(2);
    for (const window of windows) {
      expect(window.start % 2).toBe(0);
      expect(window.end % 2).toBe(0);
    }
  });
});

describe('windowSpansToIndices', () => {
  test('converts UTF-8 byte offsets to string indices, whatever order the spans come in', () => {
    const text = 'Zoë Müller 😀 schrieb an zoe@example.com aus München.';
    const byteSpan = (needle: string, entity_type: EntityType): PiiSpan => {
      const index = text.indexOf(needle);
      return {
        start: stringIndexToByteOffset(text, index),
        end: stringIndexToByteOffset(text, index + needle.length),
        entity_type,
        score: 0.9,
        text: needle,
        source: 'ner',
      };
    };

    const converted = windowSpansToIndices(text, [
      byteSpan('München', 'LOCATION'),
      byteSpan('Zoë Müller', 'PERSON'),
      byteSpan('zoe@example.com', 'EMAIL'),
    ]);

    expect(converted.map((span) => [span.text, text.slice(span.startChar, span.endChar)])).toEqual([
      ['München', 'München'],
      ['Zoë Müller', 'Zoë Müller'],
      ['zoe@example.com', 'zoe@example.com'],
    ]);
  });

  test('keeps the raw NER label and drops an empty span', () => {
    const converted = windowSpansToIndices('Jane', [
      { start: 0, end: 4, entity_type: 'PERSON', score: 0.9, text: 'Jane', source: 'ner', nerRawLabel: 'GIVENNAME' },
      { start: 2, end: 2, entity_type: 'PERSON', score: 0.9, text: '', source: 'ner' },
    ]);

    expect(converted).toHaveLength(1);
    expect(converted[0].nerRawLabel).toBe('GIVENNAME');
  });
});

describe('filterWindowSpans', () => {
  const text = 'Jane Doe met Bob on 2024-05-12 at Acme.';
  const spans: ProjectionSpan[] = [
    pspan(0, 4, 'Jane'),
    pspan(5, 8, 'Doe'),
    pspan(13, 16, 'Bob'),
    pspan(20, 30, '2024-05-12', 'DATE', { source: 'regex' }),
  ];

  test('drops spans whose group is switched off', () => {
    // Low-signal (dates among them) is off by default.
    expect(filterWindowSpans(text, spans, SETTINGS).map((span) => span.text)).toEqual(['Jane', 'Doe', 'Bob']);
    expect(
      filterWindowSpans(text, spans, settingsWith({ groupsEnabled: { ...DEFAULT_SETTINGS.groupsEnabled, 'Low-signal': true } })).map(
        (span) => span.text,
      ),
    ).toEqual(['Jane', 'Doe', 'Bob', '2024-05-12']);
  });

  test('drops spans under their threshold', () => {
    const weak = [pspan(0, 4, 'Jane', 'PERSON', { score: 0.2 }), pspan(13, 16, 'Bob')];

    expect(filterWindowSpans(text, weak, SETTINGS).map((span) => span.text)).toEqual(['Bob']);
    expect(filterWindowSpans(text, weak, SETTINGS, { PERSON: 0.1 }).map((span) => span.text)).toEqual(['Jane', 'Bob']);
  });

  test('an allowlisted phrase removes the spans it covers, however the detector split them', () => {
    const settings = settingsWith({ allowlist: [allow('Jane Doe')] });

    expect(filterWindowSpans(text, spans, settings).map((span) => span.text)).toEqual(['Bob']);
  });

  test('an allowlist pattern matching a whole span removes it', () => {
    const settings = settingsWith({ allowlist: [allow('b*')] });

    expect(filterWindowSpans(text, spans, settings).map((span) => span.text)).toEqual(['Jane', 'Doe']);
  });

  test('a blocklist match is injected as a manual span, by string index', () => {
    const unicode = 'Zoë sagt: Projekt Falke ist geheim.';
    const settings = settingsWith({ blocklist: [block('Projekt Falke', 'ORGANIZATION')] });
    const result = filterWindowSpans(unicode, [], settings);

    expect(result).toEqual([
      {
        startChar: 10,
        endChar: 23,
        text: 'Projekt Falke',
        entity_type: 'ORGANIZATION',
        score: 1.0,
        source: 'manual',
      },
    ]);
    expect(unicode.slice(result[0].startChar, result[0].endChar)).toBe('Projekt Falke');
  });

  test('the blocklist wins over the allowlist, and does not duplicate a span already there', () => {
    const settings = settingsWith({ allowlist: [allow('Bob')], blocklist: [block('Bob'), block('Jane')] });
    const result = filterWindowSpans(text, spans, settings);

    expect(result.map((span) => [span.text, span.source, span.entity_type])).toEqual([
      ['Jane', 'ner', 'PERSON'],
      ['Doe', 'ner', 'PERSON'],
      ['Bob', 'manual', 'MISC'],
    ]);
  });
});

describe('mergeWindowSpans', () => {
  const text = 'Jane Doe Smith works at Acme Corp in Berlin.';

  test('the same span reported by two windows is kept once', () => {
    const merged = mergeWindowSpans(text, [pspan(0, 8, 'Jane Doe'), pspan(0, 8, 'Jane Doe', 'PERSON', { score: 0.7 })]);

    expect(merged).toEqual([pspan(0, 8, 'Jane Doe')]);
  });

  test('a span cut short by a window edge is joined with the rest of it', () => {
    const merged = mergeWindowSpans(text, [pspan(0, 7, 'Jane Do'), pspan(5, 14, 'Doe Smith')]);

    expect(merged).toEqual([pspan(0, 14, 'Jane Doe Smith')]);
  });

  test('spans that only touch are not joined', () => {
    const merged = mergeWindowSpans(text, [pspan(5, 8, 'Doe'), pspan(0, 5, 'Jane ')]);

    expect(merged.map((span) => span.text)).toEqual(['Jane ', 'Doe']);
  });

  test('the result is sorted and has no overlaps', () => {
    const merged = mergeWindowSpans(text, [
      pspan(37, 43, 'Berlin', 'LOCATION'),
      pspan(24, 33, 'Acme Corp', 'ORGANIZATION'),
      pspan(0, 8, 'Jane Doe'),
      pspan(24, 28, 'Acme', 'ORGANIZATION'),
    ]);

    expect(merged.map((span) => span.text)).toEqual(['Jane Doe', 'Acme Corp', 'Berlin']);
    for (let i = 1; i < merged.length; i++) {
      expect(merged[i].startChar).toBeGreaterThanOrEqual(merged[i - 1].endChar);
    }
  });

  test('where two types overlap the longer wins and the other keeps what is left over', () => {
    const merged = mergeWindowSpans(text, [
      pspan(0, 14, 'Jane Doe Smith'),
      pspan(9, 28, 'Smith works at Acme', 'ORGANIZATION'),
    ]);

    expect(merged.map((span) => [span.startChar, span.endChar, span.text, span.entity_type])).toEqual([
      [0, 8, 'Jane Doe', 'PERSON'],
      [9, 28, 'Smith works at Acme', 'ORGANIZATION'],
    ]);
  });

  test('a blocklist match inside a detected span wins, and the rest of the span stays covered', () => {
    const merged = mergeWindowSpans(text, [
      pspan(0, 14, 'Jane Doe Smith'),
      pspan(5, 8, 'Doe', 'MISC', { source: 'manual', score: 1 }),
    ]);

    expect(merged.map((span) => [span.text, span.entity_type, span.source])).toEqual([
      ['Jane', 'PERSON', 'ner'],
      ['Doe', 'MISC', 'manual'],
      ['Smith', 'PERSON', 'ner'],
    ]);
  });
});

describe('scanDocument', () => {
  const personRule = [{ pattern: /Jane Doe/, entity_type: 'PERSON' as const }];

  test('finds every span once across overlapping prose windows', async () => {
    const text = proseWithNames(150);
    const doc = parseDocument('txt', text);
    const detect = fakeDetector(personRule);

    const result = await scanDocument(
      { segments: doc.segments, format: 'txt' },
      { detect, settings: SETTINGS, maxWindowChars: 1024 },
    );

    const spans = okSpans(result);
    expect(detect.windows.length).toBeGreaterThan(5);
    expect(result.status === 'ok' && result.windowCount).toBe(detect.windows.length);
    expect(spans).toHaveLength(150);
    expect(spans.every((span) => span.text === 'Jane Doe')).toBe(true);
    expect(spans.every((span) => text.slice(span.startChar, span.endChar) === 'Jane Doe')).toBe(true);
    expect(new Set(spans.map((span) => span.startChar)).size).toBe(150);
    for (let i = 1; i < spans.length; i++) {
      expect(spans[i].startChar).toBeGreaterThan(spans[i - 1].startChar);
    }
    // The detector itself saw some of them twice: that is what the overlap is.
    const reported = detect.windows.reduce((sum, window) => sum + countOf(window, 'Jane Doe'), 0);
    expect(reported).toBeGreaterThan(150);
  });

  test('converts byte offsets per window on multi-byte text', async () => {
    const text = proseWithNames(150, 'Zoë Müller 😀');
    const doc = parseDocument('txt', text);
    const detect = fakeDetector([{ pattern: /Zoë Müller/, entity_type: 'PERSON' }]);

    const spans = okSpans(
      await scanDocument({ segments: doc.segments, format: 'txt' }, { detect, settings: SETTINGS, maxWindowChars: 1024 }),
    );

    expect(spans).toHaveLength(150);
    expect(spans.every((span) => text.slice(span.startChar, span.endChar) === 'Zoë Müller')).toBe(true);
  });

  test('finds every span once across structured windows and maps each to its cell', async () => {
    const rowCount = 300;
    const csv = `id,name,city\n${Array.from({ length: rowCount }, (_, i) => `${i},Jane Doe,City ${i}`).join('\n')}\n`;
    const doc = parseDocument('csv', csv);
    const detect = fakeDetector(personRule);

    const spans = okSpans(
      await scanDocument({ segments: doc.segments, format: 'csv' }, { detect, settings: SETTINGS, maxWindowChars: 1024 }),
    );

    expect(detect.windows.length).toBeGreaterThan(3);
    expect(spans).toHaveLength(rowCount);
    for (const span of spans) {
      const segment = doc.segments[span.segmentIndex];
      expect(segment.value).toBe('Jane Doe');
      expect(segment.column).toBe(1);
      expect([span.startChar, span.endChar]).toEqual([0, 8]);
    }
    // No structured window is sent text that another one was sent.
    expect(detect.windows.join('')).toBe(buildProjection(doc.segments).text);
  });

  test('requests run one at a time, in order', async () => {
    const doc = parseDocument('txt', proseWithNames(150));
    const detect = fakeDetector(personRule);

    await scanDocument({ segments: doc.segments, format: 'txt' }, { detect, settings: SETTINGS, maxWindowChars: 1024 });

    expect(detect.maxInFlight).toBe(1);
  });

  test('reports determinate progress', async () => {
    const doc = parseDocument('txt', proseWithNames(150));
    const detect = fakeDetector(personRule);
    const progress: ScanProgress[] = [];

    const result = await scanDocument(
      { segments: doc.segments, format: 'txt' },
      { detect, settings: SETTINGS, maxWindowChars: 1024, onProgress: (p) => progress.push(p) },
    );

    const total = detect.windows.length;
    expect(result.status).toBe('ok');
    expect(progress[0]).toEqual({ completedWindows: 0, totalWindows: total });
    expect(progress).toHaveLength(total + 1);
    expect(progress.map((p) => p.completedWindows)).toEqual(Array.from({ length: total + 1 }, (_, i) => i));
    expect(progress.every((p) => p.totalWindows === total)).toBe(true);
  });

  test('an empty document is scanned without any request', async () => {
    const doc = parseDocument('txt', '');
    const detect = fakeDetector(personRule);

    const result = await scanDocument({ segments: doc.segments, format: 'txt' }, { detect, settings: SETTINGS });

    expect(result).toEqual({ status: 'ok', spans: [], nerParticipated: false, windowCount: 0 });
    expect(detect.windows).toEqual([]);
  });

  describe('a failed scan is not a clean scan', () => {
    test('a window that answers with an error fails the whole scan', async () => {
      const doc = parseDocument('txt', proseWithNames(150));
      const detect = fakeDetector(personRule, (windowIndex) =>
        windowIndex === 1 ? { spans: [], error: 'wasm exploded' } : undefined,
      );

      const result = await scanDocument(
        { segments: doc.segments, format: 'txt' },
        { detect, settings: SETTINGS, maxWindowChars: 1024 },
      );

      expect(result).toEqual({
        status: 'error',
        error: 'wasm exploded',
        windowIndex: 1,
        windowCount: expect.any(Number),
      });
      // Nothing found in the first window is handed back, and no further window is requested.
      expect(result).not.toHaveProperty('spans');
      expect(detect.windows).toHaveLength(2);
    });

    test('a request that throws fails the scan', async () => {
      const doc = parseDocument('txt', 'Jane Doe');
      const detect = jest.fn().mockRejectedValue(new Error('Extension context invalidated.'));

      const result = await scanDocument({ segments: doc.segments, format: 'txt' }, { detect, settings: SETTINGS });

      expect(result).toEqual({
        status: 'error',
        error: 'Extension context invalidated.',
        windowIndex: 0,
        windowCount: 1,
      });
    });

    test.each([
      ['no answer', undefined],
      ['an answer without spans', {}],
      ['an empty error string', { spans: [], error: '' }],
    ])('%s fails the scan', async (_what, answer) => {
      const doc = parseDocument('txt', 'Jane Doe');
      const detect = jest.fn().mockResolvedValue(answer);

      const result = await scanDocument({ segments: doc.segments, format: 'txt' }, { detect, settings: SETTINGS });

      expect(result.status).toBe('error');
    });
  });

  describe('cancellation', () => {
    test('a signal already aborted sends no request', async () => {
      const doc = parseDocument('txt', 'Jane Doe');
      const detect = fakeDetector(personRule);
      const controller = new AbortController();
      controller.abort();

      const result = await scanDocument(
        { segments: doc.segments, format: 'txt' },
        { detect, settings: SETTINGS, signal: controller.signal },
      );

      expect(result).toEqual({ status: 'canceled' });
      expect(detect.windows).toEqual([]);
    });

    test('aborting between windows stops before the next request', async () => {
      const doc = parseDocument('txt', proseWithNames(150));
      const controller = new AbortController();
      const detect = fakeDetector(personRule);
      const progress: ScanProgress[] = [];

      const result = await scanDocument(
        { segments: doc.segments, format: 'txt' },
        {
          detect,
          settings: SETTINGS,
          maxWindowChars: 1024,
          signal: controller.signal,
          onProgress: (p) => {
            progress.push(p);
            if (p.completedWindows === 2) controller.abort();
          },
        },
      );

      expect(result).toEqual({ status: 'canceled' });
      expect(detect.windows).toHaveLength(2);
    });

    test('the signal is passed down to the request in flight', async () => {
      const doc = parseDocument('txt', 'Jane Doe');
      const controller = new AbortController();
      const detect = jest.fn().mockResolvedValue({ spans: [], nerParticipated: true });

      await scanDocument({ segments: doc.segments, format: 'txt' }, { detect, settings: SETTINGS, signal: controller.signal });

      expect(detect).toHaveBeenCalledWith('Jane Doe', controller.signal);
    });

    test('a request rejected with AbortError is a cancellation, not an error', async () => {
      const doc = parseDocument('txt', 'Jane Doe');
      const detect = jest.fn().mockRejectedValue(new DOMException('Detection canceled', 'AbortError'));

      const result = await scanDocument({ segments: doc.segments, format: 'txt' }, { detect, settings: SETTINGS });

      expect(result).toEqual({ status: 'canceled' });
    });

    test('a request answered as cancelled is a cancellation', async () => {
      const doc = parseDocument('txt', 'Jane Doe');
      const detect = jest.fn().mockResolvedValue({ spans: [], canceled: true });

      const result = await scanDocument({ segments: doc.segments, format: 'txt' }, { detect, settings: SETTINGS });

      expect(result).toEqual({ status: 'canceled' });
    });
  });

  describe('nerParticipated', () => {
    test('is true when NER took part in every window', async () => {
      const doc = parseDocument('txt', proseWithNames(150));
      const result = await scanDocument(
        { segments: doc.segments, format: 'txt' },
        { detect: fakeDetector(personRule), settings: SETTINGS, maxWindowChars: 1024 },
      );

      expect(result.status === 'ok' && result.nerParticipated).toBe(true);
    });

    test('is false when a single window was regex only', async () => {
      const doc = parseDocument('txt', proseWithNames(150));
      const detect = fakeDetector(personRule, (windowIndex) =>
        windowIndex === 2 ? { nerParticipated: false } : undefined,
      );
      const result = await scanDocument(
        { segments: doc.segments, format: 'txt' },
        { detect, settings: SETTINGS, maxWindowChars: 1024 },
      );

      expect(result.status).toBe('ok');
      expect(result.status === 'ok' && result.nerParticipated).toBe(false);
      expect(okSpans(result)).toHaveLength(150);
    });

    test('is false when the answer does not say', async () => {
      const doc = parseDocument('txt', 'Jane Doe');
      const detect = jest.fn().mockResolvedValue({ spans: [] });
      const result = await scanDocument({ segments: doc.segments, format: 'txt' }, { detect, settings: SETTINGS });

      expect(result.status === 'ok' && result.nerParticipated).toBe(false);
    });
  });

  describe('lists across window edges', () => {
    // No line breaks, so windows are cut between words — sometimes between
    // "Jane" and "Doe".
    const unbroken = 'Jane Doe went home and '.repeat(220);
    const splitNames = [{ pattern: /Jane|Doe/, entity_type: 'PERSON' as const }];

    test('the fixture is cut into overlapping windows', () => {
      const projection = buildProjection(parseDocument('txt', unbroken).segments);

      expect(planWindows(projection, settingsWith({ allowlist: [allow('Jane Doe')] }), 1024).windows.length).toBeGreaterThan(3);
    });

    test('an allowlisted phrase is suppressed everywhere, window edges included', async () => {
      const doc = parseDocument('txt', unbroken);
      const settings = settingsWith({ allowlist: [allow('Jane Doe')] });

      const spans = okSpans(
        await scanDocument(
          { segments: doc.segments, format: 'txt' },
          { detect: fakeDetector(splitNames), settings, maxWindowChars: 1024 },
        ),
      );

      expect(spans).toEqual([]);
    });

    test('without the allowlist the same scan reports each word once', async () => {
      const doc = parseDocument('txt', unbroken);

      const spans = okSpans(
        await scanDocument(
          { segments: doc.segments, format: 'txt' },
          { detect: fakeDetector(splitNames), settings: SETTINGS, maxWindowChars: 1024 },
        ),
      );

      expect(spans).toHaveLength(440);
      expect(new Set(spans.map((span) => span.startChar)).size).toBe(440);
    });

    test('a blocklisted phrase is found exactly once per occurrence, window edges included', async () => {
      const doc = parseDocument('txt', unbroken);
      const settings = settingsWith({ blocklist: [block('Jane Doe', 'PERSON')] });

      const spans = okSpans(
        await scanDocument(
          { segments: doc.segments, format: 'txt' },
          { detect: fakeDetector([]), settings, maxWindowChars: 1024 },
        ),
      );

      expect(spans).toHaveLength(220);
      expect(spans.every((span) => span.text === 'Jane Doe' && span.source === 'manual')).toBe(true);
      expect(new Set(spans.map((span) => span.startChar)).size).toBe(220);
    });
  });

  describe('code blocks', () => {
    const markdown = 'Ask Jane Doe.\n\n```\nconst owner = "Jane Doe";\n```\n\nThanks, Jane Doe\n';

    test('with skipCodeBlocks, a span in a fenced block of a .md file is tagged and unselected', async () => {
      const doc = parseDocument('md', markdown);
      const spans = okSpans(
        await scanDocument(
          { segments: doc.segments, format: 'md' },
          { detect: fakeDetector(personRule), settings: settingsWith({ skipCodeBlocks: true }) },
        ),
      );

      expect(spans.map((span) => [span.inCodeBlock ?? false, span.selectedByDefault])).toEqual([
        [false, true],
        [true, false],
        [false, true],
      ]);
    });

    test('a fence that spans a window edge still tags the spans inside it', async () => {
      const code = Array.from({ length: 80 }, (_, i) => `const owner${i} = "Jane Doe"; // line ${i}`).join('\n');
      const source = `Ask Jane Doe.\n\n\`\`\`\n${code}\n\`\`\`\n\nThanks, Jane Doe\n`;
      const doc = parseDocument('md', source);
      const detect = fakeDetector(personRule);

      const spans = okSpans(
        await scanDocument(
          { segments: doc.segments, format: 'md' },
          { detect, settings: settingsWith({ skipCodeBlocks: true }), maxWindowChars: 1024 },
        ),
      );

      expect(detect.windows.length).toBeGreaterThan(2);
      expect(spans).toHaveLength(82);
      expect(spans.filter((span) => span.inCodeBlock)).toHaveLength(80);
      expect(spans[0].inCodeBlock).toBeUndefined();
      expect(spans[81].inCodeBlock).toBeUndefined();
    });

    test('without the setting nothing is tagged', async () => {
      const doc = parseDocument('md', markdown);
      const spans = okSpans(
        await scanDocument(
          { segments: doc.segments, format: 'md' },
          { detect: fakeDetector(personRule), settings: settingsWith({ skipCodeBlocks: false }) },
        ),
      );

      expect(spans.every((span) => span.inCodeBlock === undefined && span.selectedByDefault)).toBe(true);
    });

    test('a .txt file has no code blocks', async () => {
      const doc = parseDocument('txt', markdown);
      const spans = okSpans(
        await scanDocument(
          { segments: doc.segments, format: 'txt' },
          { detect: fakeDetector(personRule), settings: settingsWith({ skipCodeBlocks: true }) },
        ),
      );

      expect(spans.every((span) => span.inCodeBlock === undefined)).toBe(true);
    });
  });

  test('scans the file name along with the document', async () => {
    const doc = parseDocument('csv', 'id,name\n1,Jane Doe\n');
    const { segments, filenameSegmentIndex } = scanSegmentsFor(doc, 'Jane_Doe.csv');

    const spans = okSpans(
      await scanDocument({ segments, format: 'csv' }, { detect: fakeDetector(personRule), settings: SETTINGS }),
    );

    expect(spans.map((span) => [span.segmentIndex, span.role, span.text])).toEqual([
      [3, 'value', 'Jane Doe'],
      [filenameSegmentIndex, 'filename', 'Jane Doe'],
    ]);
  });

  test('a megabyte with 2,000 spans is filtered, mapped and replaced within a time budget', async () => {
    const filler = 'lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor. ';
    const lines: string[] = [];
    for (let i = 0; i < 2000; i++) lines.push(`Agent Ämil${i} reported: ${filler.repeat(7)}`);
    const text = `${lines.join('\n')}\n`;
    expect(text.length).toBeGreaterThan(1_000_000);

    const doc = parseDocument('txt', text);
    const settings = settingsWith({
      allowlist: [allow('lorem ipsum')],
      blocklist: [block('never appears in this text')],
      skipCodeBlocks: true,
    });
    const detect = fakeDetector([{ pattern: /Agent Ämil\d+/, entity_type: 'PERSON' }]);

    const startedAt = Date.now();
    const scanned = await scanDocument({ segments: doc.segments, format: 'txt' }, { detect, settings });
    const spans = okSpans(scanned);
    const vault = emptyVaultData();
    const result = sanitizeDocument(doc, doc.segments, spans, {
      vault: { data: vault, defaultMode: 'placeholder' },
    });
    const elapsedMs = Date.now() - startedAt;

    expect(detect.windows.length).toBeGreaterThan(60);
    expect(spans).toHaveLength(2000);
    expect(result.ok && result.replacedCount).toBe(2000);
    expect(result.ok && result.text.startsWith('[PERSON_1] reported: lorem')).toBe(true);
    expect(result.ok && result.text.includes('Ämil')).toBe(false);
    expect(vault.records).toHaveLength(2000);
    // Per-window conversion and one splice: well under a second of real work.
    // Walking a megabyte from its start for each of 2,000 spans, at filtering
    // and again at replacement, is on the order of 10^9 steps.
    expect(elapsedMs).toBeLessThan(5000);
  });
});
