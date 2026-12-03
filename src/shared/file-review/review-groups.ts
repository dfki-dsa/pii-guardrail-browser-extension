import { isSelectedByDefault } from '../file-formats/projection';
import type { Segment, SegmentRole, SegmentSpan } from '../file-formats/types';
import { normalizeKey } from '../identity-vault';
import type { EntityType } from '../message-types';

/** A few characters either side of one occurrence. Never the whole file. */
export interface ReviewSnippet {
  before: string;
  match: string;
  after: string;
}

/**
 * One row of the file review: every occurrence of one identity in one role.
 *
 * Type and normalised value are how the vault keys records, so one decision
 * here is one decision per identity. The role is part of the key so that
 * declining a JSON key does not decline the same string where it is a value.
 */
export interface ReviewGroup {
  key: string;
  entity_type: EntityType;
  role: SegmentRole;
  /** The value as first seen. */
  text: string;
  normalizedKey: string;
  spans: SegmentSpan[];
  snippets: ReviewSnippet[];
  selected: boolean;
  /** Some occurrence was cut where a detector's span crossed a cell boundary. */
  splitAcrossSegments: boolean;
  /** Some occurrence is a JSON number literal, which becomes a string. */
  typeChange: boolean;
  /** These occurrences start inside a code block of a `.md` file. */
  inCodeBlock: boolean;
  /** Added by the user or by the blocklist rather than detected. */
  manual: boolean;
}

export const MAX_GROUP_SNIPPETS = 3;
const SNIPPET_CONTEXT_CHARS = 32;
const SNIPPET_MATCH_CHARS = 80;

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ');
}

/** The text around one span, cut short on both sides. */
export function snippetFor(segments: readonly Segment[], span: SegmentSpan): ReviewSnippet {
  const segment = segments[span.segmentIndex];
  const value = segment ? (segment.scanValue ?? segment.value) : span.text;
  const from = Math.max(0, span.startChar - SNIPPET_CONTEXT_CHARS);
  const to = Math.min(value.length, span.endChar + SNIPPET_CONTEXT_CHARS);
  const match = value.slice(span.startChar, span.endChar);
  return {
    before: `${from > 0 ? '…' : ''}${oneLine(value.slice(from, span.startChar))}`,
    match: oneLine(match.length > SNIPPET_MATCH_CHARS ? `${match.slice(0, SNIPPET_MATCH_CHARS)}…` : match),
    after: `${oneLine(value.slice(span.endChar, to))}${to < value.length ? '…' : ''}`,
  };
}

function groupKey(span: SegmentSpan): string {
  return [
    span.entity_type,
    normalizeKey(span.text),
    span.role,
    span.inCodeBlock ? 'code' : 'text',
    span.selectedByDefault ? 'on' : 'off',
  ].join('\u0000');
}

/**
 * Group spans into review rows, in order of first appearance. Occurrences
 * that are unselected by default (in a code block, or an identifier-shaped
 * key found only by NER) form rows of their own, so a row's default applies to
 * all of it.
 */
export function buildReviewGroups(
  segments: readonly Segment[],
  spans: readonly SegmentSpan[],
): ReviewGroup[] {
  const groups = new Map<string, ReviewGroup>();

  for (const span of spans) {
    const key = groupKey(span);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        entity_type: span.entity_type,
        role: span.role,
        text: span.text,
        normalizedKey: normalizeKey(span.text),
        spans: [],
        snippets: [],
        selected: span.selectedByDefault,
        splitAcrossSegments: false,
        typeChange: false,
        inCodeBlock: span.inCodeBlock === true,
        manual: false,
      };
      groups.set(key, group);
    }
    group.spans.push(span);
    if (group.snippets.length < MAX_GROUP_SNIPPETS) group.snippets.push(snippetFor(segments, span));
    if (span.splitAcrossSegments) group.splitAcrossSegments = true;
    if (span.valueKind === 'number') group.typeChange = true;
    if (span.source === 'manual') group.manual = true;
  }

  return [...groups.values()];
}

/** What a row says about itself beyond its type and text. */
export function groupBadges(group: ReviewGroup): string[] {
  const badges: string[] = [];
  if (group.role === 'key') badges.push('JSON key — changes schema');
  if (group.role === 'header') badges.push('Column header');
  if (group.role === 'filename') badges.push('Filename');
  if (group.splitAcrossSegments) badges.push('Split across cells');
  if (group.typeChange) badges.push('Number → text');
  if (group.inCodeBlock) badges.push('In code block');
  if (group.manual) badges.push('Added');
  return badges;
}

/** Every span of every selected row, ready for `sanitizeDocument`. */
export function selectedSpans(groups: readonly ReviewGroup[]): SegmentSpan[] {
  const spans: SegmentSpan[] = [];
  for (const group of groups) {
    if (group.selected) spans.push(...group.spans);
  }
  return spans;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Find every occurrence of `query` in every segment, for a manual addition.
 * A paste's manual addition marks the first occurrence; a file is not read
 * again before it goes, so here it marks them all. Case is ignored.
 * Occurrences that overlap a span already under review are left to that span.
 */
export function findManualSpans(
  segments: readonly Segment[],
  query: string,
  entity_type: EntityType,
  existing: readonly SegmentSpan[],
): SegmentSpan[] {
  const needle = query.trim();
  if (needle.length === 0) return [];

  const taken = new Map<number, Array<[number, number]>>();
  for (const span of existing) {
    const ranges = taken.get(span.segmentIndex);
    if (ranges) ranges.push([span.startChar, span.endChar]);
    else taken.set(span.segmentIndex, [[span.startChar, span.endChar]]);
  }

  const found: SegmentSpan[] = [];
  const pattern = new RegExp(escapeRegExp(needle), 'gi');

  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex++) {
    const segment = segments[segmentIndex];
    const value = segment.scanValue ?? segment.value;
    if (value.length < needle.length) continue;

    const ranges = taken.get(segmentIndex) ?? [];
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(value)) !== null) {
      const startChar = match.index;
      const endChar = startChar + match[0].length;
      if (ranges.some(([start, end]) => startChar < end && endChar > start)) continue;
      found.push({
        segmentIndex,
        startChar,
        endChar,
        text: match[0],
        entity_type,
        score: 1,
        source: 'manual',
        role: segment.role,
        ...(segment.valueKind ? { valueKind: segment.valueKind } : {}),
        selectedByDefault: isSelectedByDefault(segment, 'manual'),
      });
    }
  }

  return found;
}
