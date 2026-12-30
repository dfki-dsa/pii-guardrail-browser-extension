/**
 * Privacy Guardrail — file review (identity-grouped)
 *
 * The review of one scanned file, rendered into whatever root it is given:
 * the closed shadow root of the in-page overlay, or a card on the options
 * page. One implementation, so the standalone sanitizer shows exactly what
 * the upload guard shows.
 *
 * A paste's review renders the whole input as highlighted HTML. A file can be
 * a megabyte, so this one never does: it shows one row per identity and role,
 * with a count and a few short snippets, and builds every node with
 * `textContent`.
 */

import type { ConvertedSourceFormat, OfficeFormat } from '../../shared/file-formats/encoding';
import type { FileFormat, Segment, SegmentSpan } from '../../shared/file-formats/types';
import {
  buildReviewGroups,
  findManualSpans,
  groupBadges,
  selectedSpans,
  type ReviewGroup,
} from '../../shared/file-review/review-groups';
import { ENTITY_TYPES, type EntityType } from '../../shared/message-types';

/** Above this many new vault records, the user confirms a second time. */
export const NEW_IDENTITY_CONFIRM_THRESHOLD = 200;
/** Rows rendered at once. The rest are one click away. */
const ROWS_PER_PAGE = 200;

export interface FileReviewModel {
  fileName: string;
  format: FileFormat;
  /** The file could not be parsed as its format and was scanned as plain text. */
  fallbackPlainText: boolean;
  fallbackReason?: string;
  /** The file is the text an Office or PDF document was converted to; `fileName` is the output name. */
  convertedFrom?: { sourceFormat: ConvertedSourceFormat; sourceName: string };
  /** The file is an allowlisted Office document being rewritten in place (Phase 2b). */
  rewrittenInPlace?: OfficeFormat;
  /** The file is a raster image scanned via local OCR for pixel-box redaction (Phase 4a). */
  imageOcr?: boolean;
  /** Local AI took part in every window of the scan. */
  nerParticipated: boolean;
  segments: readonly Segment[];
  spans: readonly SegmentSpan[];
  /** "typed placeholders" or "synthetic values": what replacements will look like. */
  replacementMode: 'placeholder' | 'synthetic';
  /** Whether the identity vault is on; new identities are only counted when it is. */
  vaultEnabled: boolean;
  /** Position in a queue of several files reviewed one after another. */
  position?: { index: number; total: number };
}

/** A dry run of the rebuild for the current selection. */
export interface FileReviewPreview {
  ok: boolean;
  /** Why the file cannot be rebuilt with this selection. */
  reason?: string;
  filename: string;
  newIdentities: number;
  typeChanges: number;
  formulaGuarded: number;
}

export interface FileReviewLabels {
  confirm: string;
  /** Null hides the action. */
  original: string | null;
  cancel: string;
}

export interface FileReviewCallbacks {
  /** Dry-run the rebuild for a selection. Must not change the vault. */
  preview: (spans: SegmentSpan[]) => FileReviewPreview;
  onConfirm: (spans: SegmentSpan[]) => void;
  onUploadOriginal: () => void;
  onCancel: () => void;
  /** Stop flagging a value. When absent the row action is not offered. */
  onAddToAllowlist?: (text: string) => void;
  /** Always flag a value added by hand. When absent the option is not offered. */
  onAddToBlocklist?: (text: string, entityType: EntityType) => void;
}

export interface FileReviewHandle {
  destroy: () => void;
  /** The spans currently selected. */
  selection: () => SegmentSpan[];
  /**
   * Hold or release the confirm action while the caller is acting on a
   * confirmation that takes time, so a second click cannot start it again.
   */
  setBusy: (busy: boolean) => void;
}

export const FILE_REVIEW_STYLES = `
  .pgfr { box-sizing: border-box; font-family: "IBM Plex Sans", system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 13px; line-height: 1.45; color: #0e1726; }
  .pgfr *, .pgfr *::before, .pgfr *::after { box-sizing: border-box; }
  .pgfr-head { padding: 14px 16px; border-bottom: 1px solid rgb(14 23 38 / 8%); }
  .pgfr-title { margin: 0 0 8px; font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
  .pgfr-queue { color: #64748b; font-weight: 400; font-size: 12px; margin-left: 6px; }
  .pgfr-facts { display: grid; grid-template-columns: max-content 1fr; gap: 3px 12px; margin: 0; }
  .pgfr-facts dt { color: #64748b; }
  .pgfr-facts dd { margin: 0; overflow-wrap: anywhere; }
  .pgfr-arrow { color: #64748b; margin: 0 6px; }
  .pgfr-note { margin: 10px 0 0; padding: 8px 10px; border-radius: 6px; background: #fffbeb; border: 1px solid #fde68a; color: #92400e; }
  .pgfr-note[data-tone="danger"] { background: #fef2f2; border-color: #fecaca; color: #991b1b; }
  .pgfr-tools { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 10px 16px; border-bottom: 1px solid rgb(14 23 38 / 8%); }
  .pgfr-count { color: #64748b; margin-right: auto; }
  .pgfr-list { margin: 0; padding: 0; list-style: none; }
  .pgfr-row { display: grid; grid-template-columns: auto 1fr auto; gap: 4px 10px; align-items: start; padding: 10px 16px; border-bottom: 1px solid rgb(14 23 38 / 6%); }
  .pgfr-row[data-selected="false"] .pgfr-value { color: #64748b; text-decoration: line-through; }
  .pgfr-main { min-width: 0; }
  .pgfr-line { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .pgfr-type { padding: 1px 6px; border-radius: 4px; background: #eff6ff; color: #1d4ed8; font-family: "JetBrains Mono", ui-monospace, monospace; font-size: 11px; font-weight: 600; }
  .pgfr-value { font-weight: 600; overflow-wrap: anywhere; }
  .pgfr-times { color: #64748b; font-size: 12px; }
  .pgfr-badge { padding: 1px 6px; border-radius: 999px; background: #f1f5f9; color: #334155; font-size: 11px; }
  .pgfr-badge[data-warn="true"] { background: #fef3c7; color: #92400e; }
  .pgfr-snippets { margin: 4px 0 0; padding: 0; list-style: none; color: #64748b; font-size: 12px; }
  .pgfr-snippets li { overflow-wrap: anywhere; }
  .pgfr-snippets mark { background: #fde68a; color: #0e1726; border-radius: 2px; padding: 0 1px; }
  .pgfr-empty { padding: 18px 16px; color: #64748b; }
  .pgfr-add { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; padding: 10px 16px; border-bottom: 1px solid rgb(14 23 38 / 8%); }
  .pgfr-add input[type="text"] { flex: 1 1 180px; min-width: 0; padding: 6px 8px; border: 1px solid rgb(14 23 38 / 16%); border-radius: 6px; font: inherit; }
  .pgfr-add select { padding: 6px 8px; border: 1px solid rgb(14 23 38 / 16%); border-radius: 6px; font: inherit; background: #fff; }
  .pgfr-add-status { flex-basis: 100%; color: #64748b; font-size: 12px; }
  .pgfr-add-status:empty { display: none; }
  .pgfr-always { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
  .pgfr-always input[type="checkbox"] { margin: 0; }
  .pgfr-foot { padding: 12px 16px; }
  .pgfr-ack { display: flex; gap: 8px; align-items: flex-start; margin: 0 0 10px; }
  .pgfr-actions { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
  .pgfr button { font: inherit; font-size: 12px; font-weight: 600; padding: 7px 12px; border-radius: 6px; border: 1px solid rgb(14 23 38 / 14%); background: #f7f8fa; color: #0e1726; cursor: pointer; }
  .pgfr button.pgfr-primary { border-color: #1d4ed8; background: #1d4ed8; color: #fff; }
  .pgfr button.pgfr-link { border: 0; background: transparent; color: #1d4ed8; padding: 2px 4px; font-weight: 500; }
  .pgfr button:disabled { opacity: 0.5; cursor: not-allowed; }
  .pgfr button:focus-visible, .pgfr input:focus-visible, .pgfr select:focus-visible { outline: 2px solid #1e40af; outline-offset: 2px; }
  .pgfr input[type="checkbox"] { accent-color: #1d4ed8; margin-top: 3px; }
`;

const FORMAT_LABEL: Record<FileFormat, string> = {
  txt: 'Plain text (.txt)',
  md: 'Markdown (.md)',
  csv: 'CSV (.csv)',
  json: 'JSON (.json)',
};

const SOURCE_LABEL: Record<ConvertedSourceFormat, string> = {
  docx: 'Word document (.docx)',
  xlsx: 'Excel workbook (.xlsx)',
  pdf: 'PDF document (.pdf)',
};

type Child = Node | string | null | undefined | false;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Record<string, string> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child);
  }
  return node;
}

function shorten(text: string, max = 80): string {
  const flat = text.replace(/\s+/g, ' ');
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * Render the review into `root` and wire it to `callbacks`. The caller owns
 * the surrounding surface (backdrop, card) and its styles; `FILE_REVIEW_STYLES`
 * must be present in the same style scope.
 */
export function mountFileReview(
  root: ShadowRoot | HTMLElement,
  model: FileReviewModel,
  callbacks: FileReviewCallbacks,
  labels: FileReviewLabels = {
    confirm: 'Replace and upload',
    original: 'Upload original',
    cancel: 'Cancel',
  },
): FileReviewHandle {
  let groups: ReviewGroup[] = buildReviewGroups(model.segments, model.spans);
  let shown = ROWS_PER_PAGE;
  let acknowledged = false;
  let lastPreview: FileReviewPreview | null = null;
  let busy = false;
  let needsAck = false;

  const container = el('div', { class: 'pgfr', 'data-pg-file-review': '' });
  const facts = el('dl', { class: 'pgfr-facts' });
  const notes = el('div');
  const countLabel = el('span', { class: 'pgfr-count' });
  const list = el('ul', { class: 'pgfr-list' });
  const more = el('div', { class: 'pgfr-empty' });
  const ackBox = el('input', { type: 'checkbox', id: 'pg-file-ack' });
  const ackText = el('span');
  const ack = el('label', { class: 'pgfr-ack' }, ackBox, ackText);
  const confirmButton = el('button', { type: 'button', id: 'pg-file-confirm-btn', class: 'pgfr-primary' }, labels.confirm);
  const originalButton = labels.original
    ? el('button', { type: 'button', id: 'pg-file-original-btn' }, labels.original)
    : null;
  const cancelButton = el('button', { type: 'button', id: 'pg-file-cancel-btn' }, labels.cancel);

  function fact(term: string, ...value: Child[]): void {
    facts.append(el('dt', {}, term), el('dd', {}, ...value));
  }

  function note(text: string, tone: 'warn' | 'danger' = 'warn'): void {
    notes.append(el('p', { class: 'pgfr-note', 'data-tone': tone }, text));
  }

  /** The one place that decides whether confirming is possible right now. */
  function syncConfirm(): void {
    confirmButton.disabled = busy || !(lastPreview?.ok ?? false) || (needsAck && !acknowledged);
  }

  /** Everything that depends on the selection: the facts, the notes, the footer. */
  function renderSummary(): void {
    const selection = selectedSpans(groups);
    const preview = callbacks.preview(selection);
    lastPreview = preview;
    const selectedGroups = groups.filter((group) => group.selected).length;

    facts.replaceChildren();
    notes.replaceChildren();

    const sourceName = model.convertedFrom?.sourceName ?? model.fileName;
    if (preview.filename !== sourceName) {
      fact('File', sourceName, el('span', { class: 'pgfr-arrow' }, '→'), el('strong', {}, preview.filename));
    } else {
      fact('File', sourceName);
    }
    fact(
      'Read as',
      model.imageOcr
        ? 'Image (local OCR) — redacted as PNG; EXIF metadata removed'
        : model.rewrittenInPlace
          ? `${SOURCE_LABEL[model.rewrittenInPlace]} — rewritten in place (metadata stripped)`
          : model.convertedFrom
            ? `${SOURCE_LABEL[model.convertedFrom.sourceFormat]} — converted to ${FORMAT_LABEL[model.format]}; formatting not kept`
            : model.fallbackPlainText
              ? `${FORMAT_LABEL[model.format]} — as plain text; structure not guaranteed`
              : model.format === 'csv' || model.format === 'json'
                ? `${FORMAT_LABEL[model.format]} — structured`
                : FORMAT_LABEL[model.format],
    );
    fact(
      'Checked by',
      model.nerParticipated
        ? 'Local AI and pattern detection'
        : 'Pattern detection only — names, places and addresses were not checked',
    );
    fact(
      'Replaced with',
      model.imageOcr
        ? 'Solid redaction boxes over the text we could read'
        : model.fallbackPlainText || model.replacementMode === 'placeholder'
          ? 'Typed placeholders, like [PERSON_1]'
          : 'Synthetic values — realistic stand-ins a reader cannot tell from real data',
    );
    if (model.vaultEnabled) fact('New identities', String(preview.newIdentities));
    if (preview.typeChanges > 0) {
      fact('Type changes', `${plural(preview.typeChanges, 'number')} will become text`);
    }
    if (preview.formulaGuarded > 0) {
      fact(
        'Spreadsheet safety',
        `${plural(preview.formulaGuarded, 'cell')} will get a leading apostrophe so a replacement is not read as a formula`,
      );
    }

    if (model.imageOcr) {
      note('Text we could read will be covered with solid boxes and EXIF metadata removed. Handwriting, faces, and non-text details are not covered.');
    }
    if (model.rewrittenInPlace) {
      note('Replaced in the document — document metadata is stripped. Formatting and layout are kept.');
    }
    if (model.convertedFrom) {
      note(
        model.convertedFrom.sourceFormat === 'pdf'
          ? 'Converted from PDF to text — formatting, layout, and images are not kept. This is not a redacted PDF.'
          : 'Converted to text — formatting, images, metadata, and hidden content are not kept. This is not an in-place redaction.',
      );
    }
    if (model.fallbackPlainText) {
      note(
        model.fallbackReason
          ? `${model.fallbackReason} It was scanned as plain text, and replacements are typed placeholders.`
          : 'This file was scanned as plain text, and replacements are typed placeholders.',
      );
    }
    if (!model.nerParticipated) {
      note('Local AI did not take part in this scan. Items a pattern cannot recognise — names above all — may be missing from this list.');
    }
    if (!preview.ok) {
      note(
        `This selection cannot be applied: ${preview.reason ?? 'the rewritten file would not match the original’s structure.'} Change the selection to continue.`,
        'danger',
      );
    }

    countLabel.textContent =
      groups.length === 0
        ? 'Nothing found'
        : `${selectedGroups} of ${plural(groups.length, 'item')} selected · ${plural(selection.length, 'occurrence')}`;

    needsAck = model.vaultEnabled && preview.newIdentities > NEW_IDENTITY_CONFIRM_THRESHOLD;
    ack.style.display = needsAck ? '' : 'none';
    if (needsAck) {
      ackText.textContent = `This adds ${preview.newIdentities} new identities to your identity vault. I want to add them.`;
    } else {
      acknowledged = false;
      ackBox.checked = false;
    }
    syncConfirm();
  }

  function renderRow(group: ReviewGroup): HTMLLIElement {
    const checkbox = el('input', { type: 'checkbox', 'aria-label': `Replace ${shorten(group.text, 40)}` });
    checkbox.checked = group.selected;

    const line = el(
      'div',
      { class: 'pgfr-line' },
      el('span', { class: 'pgfr-type' }, group.entity_type),
      el('span', { class: 'pgfr-value' }, shorten(group.text)),
      el('span', { class: 'pgfr-times' }, `× ${group.spans.length}`),
    );
    for (const badge of groupBadges(group)) {
      const warn = group.role === 'key' || group.role === 'header' || group.typeChange;
      line.append(el('span', { class: 'pgfr-badge', 'data-warn': String(warn) }, badge));
    }

    const snippets = el('ul', { class: 'pgfr-snippets' });
    for (const snippet of group.snippets) {
      snippets.append(el('li', {}, snippet.before, el('mark', {}, snippet.match), snippet.after));
    }

    const row = el(
      'li',
      { class: 'pgfr-row', 'data-selected': String(group.selected), 'data-role': group.role },
      checkbox,
      el('div', { class: 'pgfr-main' }, line, snippets),
    );

    checkbox.addEventListener('change', () => {
      group.selected = checkbox.checked;
      row.setAttribute('data-selected', String(group.selected));
      renderSummary();
    });

    if (callbacks.onAddToAllowlist && !group.manual) {
      const ignore = el('button', { type: 'button', class: 'pgfr-link', title: 'Add to the allowlist and stop flagging this value' }, 'Never flag');
      ignore.addEventListener('click', () => {
        callbacks.onAddToAllowlist?.(group.text);
        const dropped = group.normalizedKey;
        groups = groups.filter((candidate) => candidate.normalizedKey !== dropped || candidate.manual);
        renderList();
        renderSummary();
      });
      row.append(ignore);
    }
    return row;
  }

  function renderList(): void {
    list.replaceChildren();
    for (const group of groups.slice(0, shown)) list.append(renderRow(group));

    more.replaceChildren();
    if (groups.length === 0) {
      more.textContent = 'No personal data was found in this file.';
      more.style.display = '';
    } else if (groups.length > shown) {
      const button = el('button', { type: 'button' }, `Show ${Math.min(ROWS_PER_PAGE, groups.length - shown)} more`);
      button.addEventListener('click', () => {
        shown += ROWS_PER_PAGE;
        renderList();
      });
      more.append(`Showing ${shown} of ${groups.length} items. `, button);
      more.style.display = '';
    } else {
      more.style.display = 'none';
    }
  }

  function setAll(selected: boolean): void {
    for (const group of groups) group.selected = selected;
    renderList();
    renderSummary();
  }

  // --- Manual additions -------------------------------------------------
  const addInput = el('input', { type: 'text', placeholder: 'Text the scan missed', 'aria-label': 'Text to replace everywhere in this file' });
  const addType = el('select', { 'aria-label': 'Type of the added text' });
  for (const type of ENTITY_TYPES) addType.append(el('option', { value: type }, type));
  addType.value = 'PERSON';
  const addAlways = el('input', { type: 'checkbox' });
  const addButton = el('button', { type: 'button', id: 'pg-file-add-btn' }, 'Replace everywhere');
  const addStatus = el('span', { class: 'pgfr-add-status', role: 'status' });

  function addManual(): void {
    const query = addInput.value.trim();
    if (query.length < 2) {
      addStatus.textContent = 'Enter at least two characters.';
      return;
    }
    const entityType = addType.value as EntityType;
    const existing = groups.flatMap((group) => group.spans);
    const found = findManualSpans(model.segments, query, entityType, existing);
    if (found.length === 0) {
      addStatus.textContent = `“${shorten(query, 40)}” does not occur outside the items already listed.`;
      return;
    }
    groups = [...buildReviewGroups(model.segments, found), ...groups];
    if (addAlways.checked) callbacks.onAddToBlocklist?.(query, entityType);
    addStatus.textContent = `Added ${plural(found.length, 'occurrence')} of “${shorten(query, 40)}”.`;
    addInput.value = '';
    renderList();
    renderSummary();
  }

  addButton.addEventListener('click', addManual);
  addInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    // Enter here adds the text; it must not reach a surface-level shortcut.
    event.preventDefault();
    event.stopPropagation();
    addManual();
  });

  const allButton = el('button', { type: 'button', class: 'pgfr-link' }, 'Select all');
  const noneButton = el('button', { type: 'button', class: 'pgfr-link' }, 'Select none');
  allButton.addEventListener('click', () => setAll(true));
  noneButton.addEventListener('click', () => setAll(false));

  ackBox.addEventListener('change', () => {
    acknowledged = ackBox.checked;
    syncConfirm();
  });
  confirmButton.addEventListener('click', () => {
    if (busy || confirmButton.disabled) return;
    callbacks.onConfirm(selectedSpans(groups));
  });
  originalButton?.addEventListener('click', () => callbacks.onUploadOriginal());
  cancelButton.addEventListener('click', () => callbacks.onCancel());

  const title = el('h2', { class: 'pgfr-title' }, 'Review personal data in this file');
  if (model.position && model.position.total > 1) {
    title.append(el('span', { class: 'pgfr-queue' }, `File ${model.position.index + 1} of ${model.position.total}`));
  }

  container.append(
    el('div', { class: 'pgfr-head' }, title, facts, notes),
    el('div', { class: 'pgfr-tools' }, countLabel, allButton, noneButton),
    el(
      'div',
      { class: 'pgfr-add' },
      addInput,
      addType,
      addButton,
      callbacks.onAddToBlocklist
        ? el('label', { class: 'pgfr-always' }, addAlways, 'Always flag this')
        : null,
      addStatus,
    ),
    list,
    more,
    el('div', { class: 'pgfr-foot' }, ack, el('div', { class: 'pgfr-actions' }, cancelButton, originalButton, confirmButton)),
  );

  renderList();
  renderSummary();
  root.appendChild(container);

  return {
    destroy: () => container.remove(),
    selection: () => selectedSpans(groups),
    setBusy: (next) => {
      busy = next;
      syncConfirm();
    },
  };
}
