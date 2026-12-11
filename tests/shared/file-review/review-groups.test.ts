import { buildProjection, mapSpansToSegments, parseDocument, scanSegmentsFor } from '../../../src/shared/file-formats';
import type { ProjectionSpan, Segment, SegmentSpan } from '../../../src/shared/file-formats';
import {
  buildReviewGroups,
  findManualSpans,
  groupBadges,
  selectedSpans,
  snippetFor,
} from '../../../src/shared/file-review/review-groups';
import type { DetectionSource, EntityType } from '../../../src/shared/message-types';

/** Map every occurrence of each needle in the projection to segment spans. */
function spansFor(
  segments: readonly Segment[],
  needles: Array<[string, EntityType, DetectionSource?]>,
): SegmentSpan[] {
  const projection = buildProjection(segments);
  const found: ProjectionSpan[] = [];
  for (const [needle, entity_type, source] of needles) {
    let from = 0;
    for (;;) {
      const startChar = projection.text.indexOf(needle, from);
      if (startChar === -1) break;
      found.push({
        startChar,
        endChar: startChar + needle.length,
        text: needle,
        entity_type,
        score: 0.9,
        source: source ?? 'ner',
      });
      from = startChar + needle.length;
    }
  }
  found.sort((a, b) => a.startChar - b.startChar);
  return mapSpansToSegments(projection, segments, found);
}

describe('buildReviewGroups', () => {
  test('one row per identity, however often and however it is cased', () => {
    const doc = parseDocument('txt', 'Jane Doe wrote. JANE DOE signed. jane  doe left. Bob stayed.');
    const spans = spansFor(doc.segments, [
      ['Jane Doe', 'PERSON'],
      ['JANE DOE', 'PERSON'],
      ['jane  doe', 'PERSON'],
      ['Bob', 'PERSON'],
    ]);

    const groups = buildReviewGroups(doc.segments, spans);

    expect(groups.map((group) => [group.text, group.spans.length, group.selected])).toEqual([
      ['Jane Doe', 3, true],
      ['Bob', 1, true],
    ]);
  });

  test('the same text as two types is two rows', () => {
    const doc = parseDocument('txt', 'Berlin the city, Berlin the company');
    const [city, company] = spansFor(doc.segments, [['Berlin', 'LOCATION']]);
    const groups = buildReviewGroups(doc.segments, [city, { ...company, entity_type: 'ORGANIZATION' }]);

    expect(groups.map((group) => group.entity_type)).toEqual(['LOCATION', 'ORGANIZATION']);
  });

  test('a key and a value with the same string are separate rows with their own defaults', () => {
    const doc = parseDocument('json', '{"jordan": "jordan", "other": "jordan"}');
    const groups = buildReviewGroups(doc.segments, spansFor(doc.segments, [['jordan', 'PERSON']]));

    expect(groups.map((group) => [group.role, group.spans.length, group.selected])).toEqual([
      ['key', 1, false],
      ['value', 2, true],
    ]);
    expect(groupBadges(groups[0])).toEqual(['JSON key — changes schema']);
    expect(groupBadges(groups[1])).toEqual([]);
  });

  test('keeps at most three short snippets per row, never the whole text', () => {
    const line = `${'x'.repeat(500)} Jane Doe ${'y'.repeat(500)}\n`;
    const doc = parseDocument('txt', line.repeat(10));
    const groups = buildReviewGroups(doc.segments, spansFor(doc.segments, [['Jane Doe', 'PERSON']]));

    expect(groups).toHaveLength(1);
    expect(groups[0].spans).toHaveLength(10);
    expect(groups[0].snippets).toHaveLength(3);
    for (const snippet of groups[0].snippets) {
      expect(snippet.match).toBe('Jane Doe');
      expect(snippet.before.length).toBeLessThan(40);
      expect(snippet.after.length).toBeLessThan(40);
      expect(snippet.before.startsWith('…')).toBe(true);
      expect(snippet.after.endsWith('…')).toBe(true);
    }
  });

  test('badges say what a paste never has', () => {
    const csv = parseDocument('csv', 'first,last,phone\nJane,Doe,555 0100\n');
    const { segments } = scanSegmentsFor(csv, 'Jane_Doe.csv');
    const header = buildReviewGroups(segments, spansFor(segments, [['first', 'PERSON']]));
    const split = buildReviewGroups(segments, spansFor(segments, [['Jane | Doe', 'PERSON']]));
    const filename = buildReviewGroups(
      segments,
      spansFor(segments, [['Jane Doe', 'PERSON']]),
    );

    expect(groupBadges(header[0])).toEqual(['Column header']);
    expect(split.every((group) => groupBadges(group).includes('Split across cells'))).toBe(true);
    expect(groupBadges(filename[0])).toEqual(['Filename']);

    const json = parseDocument('json', '{"phone": 4915112345678}');
    const number = buildReviewGroups(json.segments, spansFor(json.segments, [['4915112345678', 'PHONE', 'regex']]));
    expect(groupBadges(number[0])).toEqual(['Number → text']);
  });

  test('occurrences in a code block form their own unselected row', () => {
    const doc = parseDocument('md', 'Jane Doe\n\n```\nJane Doe\n```\n');
    const [prose, code] = spansFor(doc.segments, [['Jane Doe', 'PERSON']]);
    const groups = buildReviewGroups(doc.segments, [
      prose,
      { ...code, inCodeBlock: true, selectedByDefault: false },
    ]);

    expect(groups.map((group) => [group.inCodeBlock, group.selected])).toEqual([
      [false, true],
      [true, false],
    ]);
    expect(groupBadges(groups[1])).toEqual(['In code block']);
  });

  test('selectedSpans returns every occurrence of every selected row', () => {
    const doc = parseDocument('txt', 'Jane Doe and Bob and Jane Doe');
    const groups = buildReviewGroups(
      doc.segments,
      spansFor(doc.segments, [
        ['Jane Doe', 'PERSON'],
        ['Bob', 'PERSON'],
      ]),
    );
    groups[1].selected = false;

    expect(selectedSpans(groups).map((span) => span.text)).toEqual(['Jane Doe', 'Jane Doe']);
  });
});

describe('snippetFor', () => {
  test('collapses line breaks and marks no ellipsis at the edges of the value', () => {
    const doc = parseDocument('txt', 'Dear\nJane Doe,\nhello');
    const [span] = spansFor(doc.segments, [['Jane Doe', 'PERSON']]);

    expect(snippetFor(doc.segments, span)).toEqual({ before: 'Dear ', match: 'Jane Doe', after: ', hello' });
  });
});

describe('findManualSpans', () => {
  test('finds every occurrence in every segment, ignoring case', () => {
    const doc = parseDocument('csv', 'id,note\n1,Project Falcon\n2,about project falcon again\n3,nothing\n');
    const found = findManualSpans(doc.segments, 'project falcon', 'ORGANIZATION', []);

    expect(found.map((span) => [span.segmentIndex, span.startChar, span.text, span.source, span.selectedByDefault])).toEqual([
      [3, 0, 'Project Falcon', 'manual', true],
      [5, 6, 'project falcon', 'manual', true],
    ]);
    expect(found.every((span) => span.entity_type === 'ORGANIZATION' && span.role === 'value')).toBe(true);
  });

  test('replaces every occurrence in one long text, not the first', () => {
    const doc = parseDocument('txt', 'Falcon. Falcon? Falcon!');

    expect(findManualSpans(doc.segments, 'Falcon', 'MISC', [])).toHaveLength(3);
  });

  test('leaves occurrences that overlap a span already under review', () => {
    const doc = parseDocument('txt', 'Jane Doe met Doe.');
    const existing = spansFor(doc.segments, [['Jane Doe', 'PERSON']]);
    const found = findManualSpans(doc.segments, 'Doe', 'PERSON', existing);

    expect(found.map((span) => span.startChar)).toEqual([13]);
  });

  test('treats the query as text, not as a pattern', () => {
    const doc = parseDocument('txt', 'cost (est.) is a+b, not aab');

    expect(findManualSpans(doc.segments, '(est.)', 'MISC', []).map((span) => span.text)).toEqual(['(est.)']);
    expect(findManualSpans(doc.segments, 'a+b', 'MISC', []).map((span) => span.text)).toEqual(['a+b']);
  });

  test('searches a file name by what the detectors were shown', () => {
    const doc = parseDocument('txt', 'x');
    const { segments, filenameSegmentIndex } = scanSegmentsFor(doc, 'Jane_Doe_notes.txt');
    const found = findManualSpans(segments, 'Jane Doe', 'PERSON', []);

    expect(found.map((span) => [span.segmentIndex, span.role, span.startChar, span.endChar])).toEqual([
      [filenameSegmentIndex, 'filename', 0, 8],
    ]);
  });

  test('a blank query finds nothing', () => {
    const doc = parseDocument('txt', 'anything');

    expect(findManualSpans(doc.segments, '   ', 'MISC', [])).toEqual([]);
  });
});
