/**
 * Privacy Guardrail — Review Overlay state model
 *
 * Holds the reactive state for the Svelte review overlay using Svelte
 * stores (the established pattern in this codebase — see
 * src/popup/popup-model.svelte.ts). Wraps the OverlayCallbacks so
 * components only need to call model methods; the model emits feedback
 * entries identical to the previous vanilla-TS implementation.
 */

import { derived, get, writable, type Readable, type Writable } from 'svelte/store';
import type { EntityType, FeedbackEntry, PiiSpan } from '../../shared/message-types';
import { mergeOverlappingSpans } from '../../shared/anonymizer';
import { defaultApprovals, reviewGroupKey } from '../../shared/review-defaults';
import { createTextOffsetMapper, type TextOffsetMapper } from '../../shared/text-offsets';

export interface OverlayCallbacks {
  onConfirm: (approvedSpans: PiiSpan[]) => void;
  onPasteOriginal: () => void;
  onCancel: () => void;
  onFeedback: (entry: FeedbackEntry) => void;
  onAddToAllowlist: (text: string) => void;
  onEditDetails: (text: string) => void;
  /**
   * The user flipped "Auto-mode". Applied at once, like
   * any switch: it is a standing preference, not part of this paste.
   */
  onSetAutoMode?: (enabled: boolean) => void;
}

/**
 * What the pop-up was opened for.
 *  - `paste`: a paste is being held; nothing is in the message box yet.
 *  - `replaced`: the paste was already replaced automatically, and the user
 *    asked to review it afterwards.
 */
export type OverlayContext = 'paste' | 'replaced';

export interface OverlayOptions {
  context?: OverlayContext;
  /** Whether automatic replacement is on as the pop-up opens. */
  autoMode?: boolean;
}

export interface SpanState {
  span: PiiSpan;
  enabled: boolean;
  entityType: EntityType;
  manualOverride: boolean;
  whitelisted: boolean;
}

export interface DismissMenuState {
  index: number;
  spanText: string;
  anchorRect: { top: number; right: number; bottom: number; left: number };
}

/** A selection in the original text, as UTF-16 offsets. */
export interface SelectedSnippet {
  text: string;
  start: number;
  end: number;
}

export type ThresholdResolver = (span: PiiSpan) => number;

/**
 * Returns the replacement string the real anonymiser would emit for a
 * given span. Resolvers may hold per-pass state (e.g. dedup new identities
 * by normalised text), so a fresh resolver is built for every preview
 * rebuild via `PreviewResolverFactory`.
 */
export type PreviewResolver = (span: PiiSpan) => string;
export type PreviewResolverFactory = () => PreviewResolver;

export class OverlayModel {
  readonly originalText: string;
  readonly timings?: { totalMs: number };
  private readonly thresholdFn: ThresholdResolver | null;
  private readonly callbacks: OverlayCallbacks;
  private destroyed = false;

  spanStates: Writable<SpanState[]>;
  manualSpans: Writable<PiiSpan[]>;
  confidenceThreshold: Writable<number>;
  selectedSnippet: Writable<string | null>;
  /** Where the current snippet sits in the original text, when known. */
  selectedRange: { start: number; end: number } | null = null;
  dismissMenu: Writable<DismissMenuState | null>;

  totalCount: Readable<number>;
  enabledCount: Readable<number>;
  highlightedHtml: Readable<string>;
  previewText: Readable<string>;
  mainIndices: Readable<number[]>;
  codeBlockIndices: Readable<number[]>;
  /** State of the "Auto-mode" switch. */
  autoMode: Writable<boolean>;
  /** Which items were selected when the pop-up opened. */
  private readonly initialEnabled: boolean[];
  /**
   * Identical values (same text, same detected type) share one row and one
   * decision. `groups[i]` lists every index that shares a value with `i`,
   * itself included; the first index of a group is the one that is listed.
   */
  private readonly groups: number[][];
  private readonly indexOfSpan: Map<PiiSpan, number>;
  readonly context: OverlayContext;

  private readonly previewResolverFactory: PreviewResolverFactory | null;
  /** Built on first use and kept: `originalText` never changes. */
  private offsetMapper: TextOffsetMapper | null = null;

  constructor(
    originalText: string,
    spans: PiiSpan[],
    callbacks: OverlayCallbacks,
    confidenceThreshold: number | ThresholdResolver,
    timings?: { totalMs: number },
    previewResolverFactory?: PreviewResolverFactory,
    options: OverlayOptions = {},
  ) {
    this.context = options.context ?? 'paste';
    this.autoMode = writable(options.autoMode ?? false);
    this.previewResolverFactory = previewResolverFactory ?? null;
    this.originalText = originalText;
    this.callbacks = callbacks;
    this.thresholdFn =
      typeof confidenceThreshold === 'function' ? confidenceThreshold : null;
    const initialThreshold = this.thresholdFn
      ? spans.length
        ? Math.min(...spans.map((s) => this.thresholdFn!(s)))
        : 0.5
      : (confidenceThreshold as number);

    const byKey = new Map<string, number[]>();
    this.groups = spans.map((s) => {
      const key = reviewGroupKey(s);
      let members = byKey.get(key);
      if (!members) byKey.set(key, (members = []));
      return members;
    });
    spans.forEach((_, i) => this.groups[i].push(i));
    this.indexOfSpan = new Map(spans.map((s, i) => [s, i]));

    const approvals = defaultApprovals(spans, (s) =>
      this.thresholdFn ? this.thresholdFn(s) : initialThreshold,
    );
    this.spanStates = writable(
      spans.map((s, i) => ({
        span: s,
        enabled: approvals[i],
        entityType: s.entity_type,
        manualOverride: false,
        whitelisted: false,
      })),
    );
    this.manualSpans = writable<PiiSpan[]>([]);
    this.initialEnabled = get(this.spanStates).map((s) => s.enabled);
    this.confidenceThreshold = writable(initialThreshold);
    this.selectedSnippet = writable<string | null>(null);
    this.dismissMenu = writable<DismissMenuState | null>(null);
    this.timings = timings;

    this.totalCount = derived(
      [this.spanStates, this.manualSpans],
      ([states, manuals]) =>
        states.filter((_, i) => this.isListed(i, states, manuals)).length + manuals.length,
    );
    this.enabledCount = derived(
      [this.spanStates, this.manualSpans],
      ([states, manuals]) =>
        states.filter((s, i) => s.enabled && this.isListed(i, states, manuals)).length +
        manuals.length,
    );
    this.highlightedHtml = derived(
      [this.spanStates, this.manualSpans],
      ([states, manuals]) =>
        buildHighlightedHtml(this.originalText, this.offsets(), states, manuals),
    );
    this.previewText = derived(
      [this.spanStates, this.manualSpans],
      ([states, manuals]) => {
        const resolver = this.previewResolverFactory
          ? this.previewResolverFactory()
          : null;
        return buildPreview(this.originalText, this.offsets(), states, manuals, resolver);
      },
    );
    this.mainIndices = derived([this.spanStates, this.manualSpans], ([states, manuals]) => {
      const out: number[] = [];
      for (let i = 0; i < states.length; i++) {
        if (!states[i].span.inCodeBlock && this.isListed(i, states, manuals)) out.push(i);
      }
      return out;
    });
    this.codeBlockIndices = derived([this.spanStates, this.manualSpans], ([states, manuals]) => {
      const out: number[] = [];
      for (let i = 0; i < states.length; i++) {
        if (states[i].span.inCodeBlock && this.isListed(i, states, manuals)) out.push(i);
      }
      return out;
    });
  }

  /**
   * Effective threshold for a span. The slider acts as a "min confidence"
   * floor — when the adaptive resolver is configured we take the higher of
   * the adaptive value and the slider, so dragging the slider up always
   * tightens the gate (but never loosens it below the adaptive baseline).
   */
  thresholdFor(span: PiiSpan): number {
    const slider = get(this.confidenceThreshold);
    if (!this.thresholdFn) return slider;
    return Math.max(this.thresholdFn(span), slider);
  }

  /**
   * Whether a row is dimmed as below its threshold. A row stands for every
   * occurrence of its value, so it is dimmed only when all of them are below.
   */
  isBelowThreshold(state: SpanState): boolean {
    const index = this.indexOfSpan.get(state.span);
    if (index === undefined) return state.span.score < this.thresholdFor(state.span);
    const states = get(this.spanStates);
    return this.groups[index].every(
      (i) => states[i].span.score < this.thresholdFor(states[i].span),
    );
  }

  /** How many times the value in row `index` appears in the text. */
  occurrences(index: number): number {
    return this.groups[index]?.length ?? 1;
  }

  /** The highest confidence among the occurrences of the value in row `index`. */
  groupScore(index: number): number {
    const states = get(this.spanStates);
    const members = this.groups[index] ?? [index];
    return Math.max(...members.map((i) => states[i]?.span.score ?? 0));
  }

  /**
   * True for the one index of each group of identical values that is listed:
   * the first occurrence not fully covered by a hand-marked span. A group
   * whose every occurrence is covered is not listed until a mark is removed.
   */
  private isListed(index: number, states: SpanState[], manuals: PiiSpan[]): boolean {
    const members = this.groups[index];
    return members.find((i) => !isCoveredByManual(states[i].span, manuals)) === index;
  }

  toggle(index: number, enabled: boolean): void {
    this.spanStates.update((states) => {
      if (!states[index]) return states;
      const next = states.slice();
      for (const i of this.groups[index]) {
        next[i] = { ...next[i], enabled, manualOverride: true };
      }
      return next;
    });
  }

  retype(index: number, newType: EntityType): void {
    this.spanStates.update((states) => {
      const state = states[index];
      if (!state || state.entityType === newType) return states;
      const next = states.slice();
      for (const i of this.groups[index]) {
        next[i] = { ...next[i], entityType: newType };
      }
      // One correction, however often the value appears.
      this.callbacks.onFeedback({
        text: state.span.text,
        detectedType: state.entityType,
        correctedType: newType,
        context: this.extractContext(state.span.start, state.span.end),
        timestamp: Date.now(),
      });
      return next;
    });
  }

  openDismissMenu(index: number, anchorRect: DismissMenuState['anchorRect']): void {
    const state = get(this.spanStates)[index];
    if (!state) return;
    this.dismissMenu.set({ index, spanText: state.span.text, anchorRect });
  }

  closeDismissMenu(): void {
    this.dismissMenu.set(null);
  }

  /**
   * Persistence choice from the dismiss menu:
   *  - 'none'     → just this time, no allowlist write
   *  - 'value'    → also add the exact value to the allowlist
   *  - 'pattern'  → also open options page so the user can craft a pattern
   */
  confirmDismiss(persist: 'none' | 'value' | 'pattern'): void {
    const menu = get(this.dismissMenu);
    if (!menu) return;
    const index = menu.index;
    const willWhitelist = persist !== 'none';
    let snapshot: SpanState | undefined;
    this.spanStates.update((states) => {
      snapshot = states[index];
      if (!snapshot) return states;
      const next = states.slice();
      for (const i of this.groups[index]) {
        next[i] = {
          ...next[i],
          enabled: false,
          manualOverride: true,
          whitelisted: willWhitelist,
        };
      }
      return next;
    });
    this.dismissMenu.set(null);
    if (!snapshot) return;
    const cap = snapshot;
    this.callbacks.onFeedback({
      text: cap.span.text,
      detectedType: cap.span.entity_type,
      correctedType: 'NOT_PII',
      context: this.extractContext(cap.span.start, cap.span.end),
      timestamp: Date.now(),
    });
    if (persist === 'value') this.callbacks.onAddToAllowlist(cap.span.text);
    if (persist === 'pattern') this.callbacks.onEditDetails(cap.span.text);
  }

  removeManual(index: number): void {
    this.manualSpans.update((spans) => spans.filter((_, i) => i !== index));
  }

  /**
   * Mark `text` by hand. `range` (UTF-16 offsets into the original text)
   * pins the exact occurrence the user selected; without it, or if it does
   * not match `text`, the first occurrence is used. Earlier hand-marked spans
   * it fully covers give way to it; detected occurrences it fully covers are
   * hidden while it exists, without changing their own state. Spans that only
   * partly overlap it are kept, and are merged with it when replacing.
   */
  addManual(
    text: string,
    entityType: EntityType,
    range?: { start: number; end: number },
  ): boolean {
    let startIdx: number;
    let endIdx: number;
    if (range && this.originalText.slice(range.start, range.end) === text) {
      startIdx = range.start;
      endIdx = range.end;
    } else {
      startIdx = this.originalText.indexOf(text);
      if (startIdx === -1) return false;
      endIdx = startIdx + text.length;
    }
    const start = this.offsets().stringIndexToByteOffset(startIdx);
    const end = this.offsets().stringIndexToByteOffset(endIdx);
    const span: PiiSpan = {
      start,
      end,
      entity_type: entityType,
      score: 1.0,
      text,
      source: 'manual',
    };
    this.manualSpans.update((spans) => [
      ...spans.filter((m) => !covers(span, m)),
      span,
    ]);
    this.callbacks.onFeedback({
      text,
      detectedType: null,
      correctedType: entityType,
      context: this.extractContext(span.start, span.end),
      timestamp: Date.now(),
    });
    this.setSelectedSnippet(null);
    return true;
  }

  setSelectedSnippet(snippet: string | SelectedSnippet | null): void {
    if (snippet !== null && typeof snippet === 'object') {
      this.selectedRange = { start: snippet.start, end: snippet.end };
      this.selectedSnippet.set(snippet.text);
    } else {
      this.selectedRange = null;
      this.selectedSnippet.set(snippet);
    }
  }

  setThreshold(value: number): void {
    this.confidenceThreshold.set(value);
    this.spanStates.update((states) => {
      const approvals = defaultApprovals(
        states.map((s) => s.span),
        (span) => this.thresholdFor(span),
      );
      return states.map((s, i) =>
        s.manualOverride ? s : { ...s, enabled: approvals[i] },
      );
    });
  }

  confirm(): PiiSpan[] {
    if (this.destroyed) return [];
    this.destroyed = true;
    const states = get(this.spanStates);
    const manuals = get(this.manualSpans);
    const all = [...approvedDetections(states, manuals), ...manuals];
    this.callbacks.onConfirm(all);
    return all;
  }

  /**
   * The main button, and Enter.
   *
   * Labelled "Replace and paste" in both contexts. For a held paste that is
   * exactly what it does. For a paste that was already replaced it depends on
   * whether the user changed anything: with nothing changed there is nothing
   * to apply, and the replacement already in the message box is simply kept.
   */
  primary(): void {
    if (this.context === 'replaced' && !this.hasChanges()) {
      this.cancel();
      return;
    }
    this.confirm();
  }

  /**
   * Whether the selection differs from what the pop-up opened with: an item
   * ticked or unticked, a type changed, or something marked by hand.
   */
  hasChanges(): boolean {
    return (
      get(this.manualSpans).length > 0 ||
      get(this.spanStates).some(
        (s, i) => s.enabled !== this.initialEnabled[i] || s.entityType !== s.span.entity_type,
      )
    );
  }

  setAutoMode(enabled: boolean): void {
    if (this.destroyed || get(this.autoMode) === enabled) return;
    this.autoMode.set(enabled);
    this.callbacks.onSetAutoMode?.(enabled);
  }

  pasteOriginal(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.callbacks.onPasteOriginal();
  }

  cancel(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.callbacks.onCancel();
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  private offsets(): TextOffsetMapper {
    return (this.offsetMapper ??= createTextOffsetMapper(this.originalText));
  }

  private extractContext(start: number, end: number): string {
    const startIndex = this.offsets().byteOffsetToStringIndex(start);
    const endIndex = this.offsets().byteOffsetToStringIndex(end);
    const ctxStart = Math.max(0, startIndex - 20);
    const ctxEnd = Math.min(this.originalText.length, endIndex + 20);
    return this.originalText.slice(ctxStart, ctxEnd);
  }
}

function buildHighlightedHtml(
  originalText: string,
  offsets: TextOffsetMapper,
  states: SpanState[],
  manuals: PiiSpan[],
): string {
  type Marker =
    | { kind: 'detected'; index: number; state: SpanState }
    | { kind: 'manual'; span: PiiSpan };
  const markers: Marker[] = [];
  states.forEach((state, index) => {
    if (state.span.inCodeBlock || isCoveredByManual(state.span, manuals)) return;
    markers.push({ kind: 'detected', index, state });
  });
  manuals.forEach((span) => markers.push({ kind: 'manual', span }));
  const spanOf = (m: Marker) => (m.kind === 'detected' ? m.state.span : m.span);
  markers.sort((a, b) => {
    const sa = spanOf(a);
    const sb = spanOf(b);
    return (
      sa.start - sb.start ||
      Number(b.kind === 'manual') - Number(a.kind === 'manual') ||
      (sb.end - sb.start) - (sa.end - sa.start)
    );
  });

  let result = '';
  let cursor = 0;
  for (const marker of markers) {
    const span = marker.kind === 'detected' ? marker.state.span : marker.span;
    const type =
      marker.kind === 'detected' ? marker.state.entityType : span.entity_type;
    const start = offsets.byteOffsetToStringIndex(span.start);
    const end = offsets.byteOffsetToStringIndex(span.end);
    if (start < cursor) continue;
    result += escapeHtml(originalText.slice(cursor, start));
    const enabled = marker.kind === 'detected' ? marker.state.enabled : true;
    const classes = ['pg-highlight', `pg-highlight-${type.toLowerCase()}`];
    if (!enabled) classes.push('pg-highlight-off');
    const dataAttr =
      marker.kind === 'detected' ? ` data-pg-span-index="${marker.index}"` : '';
    result +=
      `<span class="${classes.join(' ')}"${dataAttr} ` +
      `title="${type} (${(span.score * 100).toFixed(0)}%)">` +
      `${escapeHtml(span.text)}</span>`;
    cursor = end;
  }
  result += escapeHtml(originalText.slice(cursor));
  return result;
}

function buildPreview(
  originalText: string,
  offsets: TextOffsetMapper,
  states: SpanState[],
  manuals: PiiSpan[],
  resolver: PreviewResolver | null,
): string {
  // Same overlap handling as the real anonymiser, so the preview matches it.
  const all = mergeOverlappingSpans(
    originalText,
    [...approvedDetections(states, manuals), ...manuals],
    offsets,
  );
  const counters: Record<string, number> = {};
  let result = '';
  let cursor = 0;
  for (const span of all) {
    const start = offsets.byteOffsetToStringIndex(span.start);
    const end = offsets.byteOffsetToStringIndex(span.end);
    result += escapeHtml(originalText.slice(cursor, start));
    counters[span.entity_type] = (counters[span.entity_type] || 0) + 1;
    const token = resolver
      ? resolver(span)
      : `[${span.entity_type}_${counters[span.entity_type]}]`;
    result +=
      `<span class="pg-highlight pg-highlight-${span.entity_type.toLowerCase()}" ` +
      `title="${span.entity_type} (${(span.score * 100).toFixed(0)}%)">` +
      `${escapeHtml(token)}</span>`;
    cursor = end;
  }
  result += escapeHtml(originalText.slice(cursor));
  return result;
}

/** Ticked detections not hidden by a hand-marked span, with their chosen type. */
function approvedDetections(states: SpanState[], manuals: PiiSpan[]): PiiSpan[] {
  return states
    .filter((s) => s.enabled && !isCoveredByManual(s.span, manuals))
    .map((s) => ({ ...s.span, entity_type: s.entityType }));
}

function covers(outer: PiiSpan, inner: PiiSpan): boolean {
  return outer.start <= inner.start && outer.end >= inner.end;
}

function isCoveredByManual(span: PiiSpan, manuals: PiiSpan[]): boolean {
  return manuals.some((m) => covers(m, span));
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
