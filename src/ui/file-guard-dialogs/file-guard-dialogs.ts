/**
 * Privacy Guardrail — upload guard dialogs (Shadow DOM)
 *
 * The questions the upload guard has to ask while it is holding a file: what
 * to do with a file it cannot review, and what to do when a scan, a rebuild or
 * the hand-back to the page failed. Every one of them fails closed — closing
 * the dialog uploads nothing.
 */

import type { ThemeSetting } from '../../shared/message-types';
import { isCoveredByLaterModal, onRemovedFromPage } from '../shared/modal-stack';

const STYLES = `
  :host { all: initial; }
  .backdrop {
    position: fixed; inset: 0; z-index: 2147483647;
    display: flex; align-items: center; justify-content: center; padding: 20px;
    background: rgba(6, 8, 18, 0.52);
    font-family: system-ui, -apple-system, Segoe UI, sans-serif;
  }
  .dialog {
    width: min(460px, 100%); box-sizing: border-box; border-radius: 16px; padding: 20px;
    background: #18192b; color: #e9eaf6;
    border: 1px solid rgba(92, 96, 130, 0.72);
    box-shadow: 0 18px 50px rgba(0, 0, 0, 0.38);
  }
  .dialog[data-theme="light"] {
    background: #ffffff; color: #1f2933; border-color: #e4e6eb;
    box-shadow: 0 18px 50px rgba(15, 23, 42, 0.18);
  }
  h2 { margin: 0 0 10px; font-size: 17px; line-height: 1.3; font-weight: 650; overflow-wrap: anywhere; }
  p { margin: 0 0 12px; font-size: 13px; line-height: 1.5; color: #b8bbd0; overflow-wrap: anywhere; }
  .dialog[data-theme="light"] p { color: #52606d; }
  label { display: flex; align-items: center; gap: 8px; margin: 4px 0 16px; font-size: 13px; color: inherit; }
  input { accent-color: #3b82f6; }
  .actions { display: flex; justify-content: flex-end; gap: 10px; flex-wrap: wrap; margin-top: 6px; }
  button { font: inherit; border-radius: 9px; padding: 8px 13px; cursor: pointer; font-size: 13px; }
  .secondary { background: transparent; color: inherit; border: 1px solid rgba(136, 140, 170, 0.55); }
  .primary { background: #2563eb; color: #fff; border: 1px solid #2563eb; font-weight: 600; }
  button:focus-visible, input:focus-visible { outline: 2px solid #60a5fa; outline-offset: 2px; }

  .notice {
    position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); z-index: 2147483646;
    display: flex; align-items: center; gap: 12px; max-width: min(560px, calc(100vw - 32px));
    box-sizing: border-box; padding: 10px 12px 10px 14px; border-radius: 10px;
    background: #18192b; color: #e9eaf6; border: 1px solid rgba(92, 96, 130, 0.72);
    box-shadow: 0 8px 28px rgba(0, 0, 0, 0.35);
    font-family: system-ui, -apple-system, Segoe UI, sans-serif; font-size: 13px; line-height: 1.4;
  }
  .notice[data-theme="light"] { background: #ffffff; color: #1f2933; border-color: #e4e6eb; }
  .notice span { overflow-wrap: anywhere; }
  .notice button { padding: 6px 10px; white-space: nowrap; }
  .notice .close { border: 0; background: transparent; color: inherit; font-size: 18px; line-height: 1; padding: 0 4px; opacity: 0.75; }
`;

interface DialogAction<T extends string> {
  id: T;
  label: string;
  primary?: boolean;
}

interface DialogSpec<T extends string> {
  kind: string;
  title: string;
  paragraphs: string[];
  checkboxLabel?: string;
  actions: Array<DialogAction<T>>;
  theme: ThemeSetting;
}

interface DialogAnswer<T extends string> {
  /** The button pressed, or null when the dialog was closed without choosing. */
  action: T | null;
  checked: boolean;
}

const DIALOG_HOST_ID = 'pg-file-guard-dialog-host';
const NOTICE_HOST_ID = 'pg-file-guard-notice-host';

/** Closes the dialog that is open, as if it had been dismissed without a choice. */
let dismissOpenDialog: (() => void) | null = null;

function showDialog<T extends string>(spec: DialogSpec<T>): Promise<DialogAnswer<T>> {
  // One at a time. A dialog still open is answered as dismissed — which
  // uploads nothing — rather than left behind unanswered with its Escape
  // listener still on the document, where it would take the key meant for
  // this one.
  dismissOpenDialog?.();
  document.getElementById(DIALOG_HOST_ID)?.remove();
  const previousActive = document.activeElement;

  const host = document.createElement('div');
  host.id = DIALOG_HOST_ID;
  const shadow = host.attachShadow({ mode: 'closed' });

  const style = document.createElement('style');
  style.textContent = STYLES;
  const backdrop = document.createElement('div');
  backdrop.className = 'backdrop';
  const dialog = document.createElement('section');
  dialog.className = 'dialog';
  dialog.setAttribute('data-theme', spec.theme);
  dialog.setAttribute('data-kind', spec.kind);
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'pg-file-dialog-title');

  const title = document.createElement('h2');
  title.id = 'pg-file-dialog-title';
  title.textContent = spec.title;
  dialog.appendChild(title);

  for (const text of spec.paragraphs) {
    const paragraph = document.createElement('p');
    paragraph.textContent = text;
    dialog.appendChild(paragraph);
  }

  let checkbox: HTMLInputElement | null = null;
  if (spec.checkboxLabel) {
    const label = document.createElement('label');
    checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'remember';
    const caption = document.createElement('span');
    caption.textContent = spec.checkboxLabel;
    label.append(checkbox, caption);
    dialog.appendChild(label);
  }

  const actions = document.createElement('div');
  actions.className = 'actions';
  const buttons: HTMLButtonElement[] = [];
  for (const action of spec.actions) {
    const button = document.createElement('button');
    button.type = 'button';
    button.id = `pg-file-dialog-${action.id}`;
    button.className = action.primary ? 'primary' : 'secondary';
    button.textContent = action.label;
    button.dataset.action = action.id;
    actions.appendChild(button);
    buttons.push(button);
  }
  dialog.appendChild(actions);
  backdrop.appendChild(dialog);
  shadow.append(style, backdrop);
  // Enter or Space on a button here must not travel on to the document, where
  // a paste review open behind this dialog would take Enter as "confirm".
  // Not when another dialog has opened over this one: then the key is that
  // dialog's, wherever focus happens to be.
  host.addEventListener('keydown', (event) => {
    if (!isCoveredByLaterModal(host)) event.stopPropagation();
  });
  document.body.appendChild(host);

  return new Promise((resolve) => {
    const dismiss = (): void => finish(null);
    let settled = false;
    const finish = (action: T | null): void => {
      if (settled) return;
      settled = true;
      stopWatchingRemoval();
      if (dismissOpenDialog === dismiss) dismissOpenDialog = null;
      document.removeEventListener('keydown', onKeyDown, true);
      const checked = action !== null && checkbox?.checked === true;
      host.remove();
      if (previousActive instanceof HTMLElement) previousActive.focus();
      resolve({ action, checked });
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      // Taken off the page by something other than an answer: it has no say
      // over a key any more, and must not keep it from whoever does.
      if (!host.isConnected) {
        document.removeEventListener('keydown', onKeyDown, true);
        return;
      }
      // The dialog on top closes. If that is another one, opened over this,
      // the key is left for it.
      if (isCoveredByLaterModal(host)) return;
      event.preventDefault();
      // This dialog only: the same Escape must not also close what is behind it.
      event.stopImmediatePropagation();
      finish(null);
    };

    for (const button of buttons) {
      button.addEventListener('click', () => finish(button.dataset.action as T));
    }
    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop) finish(null);
    });
    document.addEventListener('keydown', onKeyDown, true);
    // Taken off the page by the page: answered as a dismissal, so the turn and
    // the uploads queued behind it move on.
    const stopWatchingRemoval = onRemovedFromPage(host, dismiss);
    dismissOpenDialog = dismiss;
    // Focus the safe choice: the action that uploads nothing.
    (buttons.find((button) => button.dataset.action === 'cancel') ?? buttons[0])?.focus();
  });
}

function nameList(names: readonly string[]): string {
  if (names.length === 0) return 'this file';
  if (names.length === 1) return names[0];
  return `${names[0]} and ${names.length - 1} more`;
}

export interface UnsupportedFileDialogOptions {
  names: readonly string[];
  /** Images and documents are remembered apart: pasted screenshots are frequent. */
  kind: 'image' | 'document';
  /** Why, in words: "this file type is not reviewed yet". */
  reason: string;
  theme: ThemeSetting;
}

export interface UnsupportedFileDialogResult {
  decision: 'upload-unreviewed' | 'cancel';
  /** Only ever true for a choice the user made with a button. */
  remember: boolean;
}

export async function showUnsupportedFileDialog(
  options: UnsupportedFileDialogOptions,
): Promise<UnsupportedFileDialogResult> {
  const answer = await showDialog({
    kind: 'unsupported',
    title: `Privacy Guardrail can’t review ${nameList(options.names)} yet.`,
    paragraphs: [
      `Not reviewed because ${options.reason}. If you upload it, it goes to this site exactly as it is, with any personal data in it.`,
    ],
    checkboxLabel:
      options.kind === 'image'
        ? 'Remember my choice for images'
        : 'Remember my choice for unsupported documents',
    actions: [
      { id: 'cancel', label: 'Cancel' },
      { id: 'upload-unreviewed', label: 'Upload without review', primary: true },
    ],
    theme: options.theme,
  });

  if (answer.action === null) return { decision: 'cancel', remember: false };
  return { decision: answer.action, remember: answer.checked };
}

export type FileFailureKind =
  /** Detection failed for some part of the file; nothing found so far can be trusted. */
  | 'scan-failed'
  /** The rewritten file would not have the structure of the original. */
  | 'rebuild-failed'
  /** The page has no file input the file can be handed back through. */
  | 'reinject-failed'
  /** The rewritten file uses a replacement this page already uses for another value. */
  | 'token-clash'
  /** The extension was reloaded under this page. */
  | 'extension-reloaded';

export type FileFailureDecision = 'retry' | 'save-copy' | 'upload-original' | 'cancel';

export interface FileFailureDialogOptions {
  kind: FileFailureKind;
  name: string;
  /** The specific reason, when there is one worth showing. */
  detail?: string;
  /** Offer "Save sanitized copy": the rebuild succeeded and only the hand-back failed. */
  canSaveCopy?: boolean;
  /** Offer "Upload original". Not offered when there is no way to hand a file to the page. */
  canUploadOriginal?: boolean;
  theme: ThemeSetting;
}

const FAILURE_COPY: Record<FileFailureKind, { title: (name: string) => string; body: string }> = {
  'scan-failed': {
    title: (name) => `${name} could not be scanned.`,
    body: 'The scan did not finish, so the file was not reviewed and has not been uploaded.',
  },
  'rebuild-failed': {
    title: (name) => `${name} could not be rewritten safely.`,
    body: 'Replacing the selected items would change the structure of the file, so no rewritten copy was made and nothing has been uploaded.',
  },
  'reinject-failed': {
    title: (name) => `${name} could not be attached.`,
    body: 'Privacy Guardrail could not tell which upload control on this page to use, so nothing has been uploaded.',
  },
  'token-clash': {
    title: (name) => `${name} was not uploaded.`,
    body: 'This tab already uses a replacement from this file for a different value, so a reply about the file could be restored to the wrong one. Nothing has been uploaded.',
  },
  'extension-reloaded': {
    title: () => 'Privacy Guardrail was updated or reloaded.',
    body: 'Refresh this page to review files again. Nothing has been uploaded.',
  },
};

/** Ask what to do with a held file after something failed. Closing the dialog is "Cancel". */
export async function showFileFailureDialog(
  options: FileFailureDialogOptions,
): Promise<FileFailureDecision> {
  const copy = FAILURE_COPY[options.kind];
  const actions: Array<DialogAction<FileFailureDecision>> = [{ id: 'cancel', label: 'Cancel' }];
  if (options.canUploadOriginal) actions.push({ id: 'upload-original', label: 'Upload original' });
  if (options.canSaveCopy) actions.push({ id: 'save-copy', label: 'Save sanitized copy', primary: true });
  if (options.kind === 'scan-failed') actions.push({ id: 'retry', label: 'Retry', primary: true });

  const answer = await showDialog({
    kind: options.kind,
    title: copy.title(options.name),
    paragraphs: options.detail ? [copy.body, options.detail] : [copy.body],
    actions,
    theme: options.theme,
  });
  return answer.action ?? 'cancel';
}

export interface FileNoticeOptions {
  message: string;
  /** Label of the optional action button, e.g. "Save sanitized copy". */
  actionLabel?: string;
  onAction?: () => void;
  theme: ThemeSetting;
  /** How long the notice stays. A notice with an action stays until closed. */
  durationMs?: number;
}

/**
 * A notice that does not block the page: a line of text, an optional action,
 * and a close button. Returns a function that removes it.
 */
export function showFileNotice(options: FileNoticeOptions): () => void {
  document.getElementById(NOTICE_HOST_ID)?.remove();

  const host = document.createElement('div');
  host.id = NOTICE_HOST_ID;
  const shadow = host.attachShadow({ mode: 'closed' });

  const style = document.createElement('style');
  style.textContent = STYLES;
  const notice = document.createElement('div');
  notice.className = 'notice';
  notice.setAttribute('data-theme', options.theme);
  notice.setAttribute('role', 'status');
  notice.setAttribute('aria-live', 'polite');

  const text = document.createElement('span');
  text.textContent = options.message;
  notice.appendChild(text);

  let timer: ReturnType<typeof setTimeout> | null = null;
  const remove = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    host.remove();
  };

  if (options.actionLabel && options.onAction) {
    const action = document.createElement('button');
    action.type = 'button';
    action.id = 'pg-file-notice-action-btn';
    action.className = 'primary';
    action.textContent = options.actionLabel;
    action.addEventListener('click', () => options.onAction?.());
    notice.appendChild(action);
  }

  const close = document.createElement('button');
  close.type = 'button';
  close.id = 'pg-file-notice-close-btn';
  close.className = 'close';
  close.setAttribute('aria-label', 'Close');
  close.textContent = '×';
  close.addEventListener('click', remove);
  notice.appendChild(close);

  shadow.append(style, notice);
  document.body.appendChild(host);

  const duration = options.durationMs ?? (options.actionLabel ? 0 : 6000);
  if (duration > 0) timer = setTimeout(remove, duration);
  return remove;
}

/**
 * Save a file to disk through a download link on a blob URL — no `downloads`
 * permission involved. The URL is revoked once the browser has had time to
 * start the download.
 */
export function downloadFile(file: Blob, filename: string): void {
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
