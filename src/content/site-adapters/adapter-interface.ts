import {
  findInFormControl,
  findTextRange,
  normalizeLineEnds,
  stripIgnorable,
  trimIgnorable,
  type OccurrenceHint,
} from '../composer-text-range';

/**
 * Interface for site-specific DOM adapters.
 * Each LLM chat site has different DOM structure — adapters abstract those differences.
 */
export interface SiteAdapter {
  /** Human-readable site name for logging. */
  readonly name: string;

  /** Find the main chat input element (contentEditable div or textarea). */
  getInputElement(): HTMLElement | null;

  /** Find all AI response elements currently in the DOM. */
  getResponseElements(): HTMLElement[];

  /**
   * Find the user's own messages currently in the DOM. They never get a
   * reveal banner. Optional: the generic adapter can't know them.
   */
  getUserMessageElements?(): HTMLElement[];

  /**
   * Insert text into the input element in a way that the site's framework
   * (React, ProseMirror, etc.) recognizes as user input.
   */
  insertText(element: HTMLElement, text: string): void;

  /**
   * Set up a MutationObserver to watch for new AI response elements.
   * Calls the callback with each new response element.
   */
  observeResponses(callback: (element: HTMLElement) => void): MutationObserver;

  /**
   * A hint for which file input serves the composer, used only to choose
   * between candidates when a dropped or pasted file is handed back to the
   * page. A hint that has rotted costs the re-injection — the user is offered
   * the sanitized copy as a download — and never the hold.
   */
  getFileInput?(): HTMLInputElement | null;

  /**
   * How a dropped or pasted file goes back to the page. Unset: through a file
   * input, chosen as `getFileInput` describes. `'paste'`: pasted into the
   * message box, as a clipboard holding the files, and no input is tried.
   *
   * Set only for a site where that was seen to work on the live page. Gemini
   * has no file input until its "+" menu has been opened, then several alike,
   * and handles a drop itself; it takes a scripted paste of files, but not a
   * scripted drop (checked by hand, December 2026).
   */
  readonly fileHandBack?: 'paste';

  /**
   * The box around the message box, where the site shows files attached to
   * the message being written, for a site where that is not the message
   * box's `form` or `fieldset`. No reveal banner is put inside it.
   */
  getComposerBox?(): HTMLElement | null;
}

/**
 * The file input closest to the composer: the only `input[type="file"]` under
 * the nearest ancestor that has any. Two at the same level is an ambiguity
 * this cannot settle, so it answers null rather than guessing.
 *
 * No site selector is involved. What each site's upload control really looks
 * like is a Phase 0 question (ADR-0003); until it is answered this is the most
 * that can be said without inventing markup.
 */
export function fileInputNear(composer: HTMLElement | null): HTMLInputElement | null {
  let scope: HTMLElement | null = composer?.parentElement ?? null;
  while (scope) {
    const inputs = scope.querySelectorAll<HTMLInputElement>('input[type="file"]');
    if (inputs.length === 1) return inputs[0];
    if (inputs.length > 1) return null;
    scope = scope.parentElement;
  }
  return null;
}

const TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'email', 'tel', '']);

/**
 * True when the element is a form control whose caret lives on
 * `selectionStart`/`selectionEnd` rather than in a DOM Range.
 *
 * Composers built on `<textarea>` (ChatGPT's current web client) must not be
 * driven through `window.getSelection()`: a textarea's internal caret is not
 * addressable as a Range, so adding one moves the selection outside the
 * control and the insert lands in the wrong place — or nowhere.
 *
 * Uses `tagName` rather than `instanceof` so the check also holds for
 * elements from another realm (e.g. inside an iframe).
 */
export function isTextFormControl(
  element: HTMLElement | null,
): element is HTMLTextAreaElement | HTMLInputElement {
  if (!element) return false;
  if (element.tagName === 'TEXTAREA') return true;
  return (
    element.tagName === 'INPUT' &&
    TEXT_INPUT_TYPES.has((element as HTMLInputElement).type)
  );
}

/**
 * Run the `insertText` execCommand, reporting failure instead of throwing.
 *
 * execCommand is the only insertion path that both respects the caret and
 * lets the site's own editor keep its state in sync, so it stays the first
 * choice — but it is long deprecated and absent in some environments, so
 * every caller must be able to fall back.
 */
function tryExecInsertText(text: string): boolean {
  if (typeof document.execCommand !== 'function') return false;
  try {
    return document.execCommand('insertText', false, text);
  } catch {
    return false;
  }
}

/**
 * Assign through the prototype's native `value` setter so frameworks that
 * cache the last value they wrote (React and friends) still observe the
 * change and do not revert the field on their next render.
 */
function setFormControlValue(
  element: HTMLTextAreaElement | HTMLInputElement,
  value: string,
): void {
  const prototype =
    element.tagName === 'TEXTAREA'
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value');
  if (descriptor?.set) {
    descriptor.set.call(element, value);
  } else {
    element.value = value;
  }
}

/** Insert text at the caret of a `<textarea>` / `<input>` composer. */
function insertIntoFormControl(
  element: HTMLTextAreaElement | HTMLInputElement,
  text: string,
): void {
  element.focus();

  // execCommand respects the control's current selection and keeps both the
  // site's own input handling and the browser undo stack intact.
  if (tryExecInsertText(text)) return;

  // Fallback: splice the text in at the caret ourselves.
  const start = element.selectionStart ?? element.value.length;
  const end = element.selectionEnd ?? start;
  setFormControlValue(
    element,
    element.value.slice(0, start) + text + element.value.slice(end),
  );

  const caret = start + text.length;
  try {
    element.setSelectionRange(caret, caret);
  } catch {
    // Input types such as `email` reject setSelectionRange; the value is
    // already correct, only the caret position is lost.
  }

  element.dispatchEvent(
    new InputEvent('input', {
      inputType: 'insertText',
      data: text,
      bubbles: true,
      cancelable: true,
    }),
  );
}

/**
 * Hand text to a Lexical editor (Perplexity, Copilot) as an input event of
 * its own kind. `execCommand` works there too, but Lexical then puts the text
 * into a single line and every line break in it is lost.
 *
 * `insertReplacementText` with a data transfer is what a browser sends for a
 * spelling correction. Not `insertFromPaste`: newer Lexical versions expect a
 * real paste behind that one and insert nothing. False when the editor did
 * not take the event, and nothing was inserted.
 */
function tryLexicalInsertText(element: HTMLElement, text: string): boolean {
  if (element.getAttribute('data-lexical-editor') !== 'true') return false;
  if (typeof DataTransfer !== 'function') return false;
  const dataTransfer = new DataTransfer();
  dataTransfer.setData('text/plain', text);
  const event = new InputEvent('beforeinput', {
    inputType: 'insertReplacementText',
    dataTransfer,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  element.dispatchEvent(event);
  return event.defaultPrevented;
}

/**
 * Insert text using execCommand (deprecated but most reliable for contentEditable).
 * Falls back to InputEvent dispatch if execCommand fails.
 */
export function insertTextCompat(element: HTMLElement, text: string): void {
  if (isTextFormControl(element)) {
    insertIntoFormControl(element, text);
    return;
  }

  element.focus();

  // Preserve the current selection/cursor position so the pasted text
  // is inserted where the user's caret was, rather than replacing
  // the entire field content. If there is no selection (e.g. element
  // just received focus), collapse to the end so we append.
  const selection = window.getSelection();
  if (selection && selection.rangeCount === 0) {
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false); // collapse to end
    selection.removeAllRanges();
    selection.addRange(range);
  }

  if (tryLexicalInsertText(element, text)) return;

  // Try execCommand first (works with React/ProseMirror state sync).
  // insertText replaces the current selection (or inserts at caret if collapsed).
  const success = tryExecInsertText(text);

  if (!success) {
    // Fallback: dispatch InputEvent — insert at caret via Range API
    if (selection && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0);
      range.deleteContents();
      range.insertNode(document.createTextNode(text));
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    } else {
      element.textContent = (element.textContent || '') + text;
    }
    element.dispatchEvent(
      new InputEvent('input', {
        inputType: 'insertText',
        data: text,
        bubbles: true,
        cancelable: true,
      })
    );
  }
}

/** Upper bound for the wait below, should no `selectionchange` arrive. */
const SELECTION_NOTICED_MS = 60;

/**
 * Resolves once the page's editor had the chance to take on a selection set
 * by script. The browser announces one with `selectionchange`, in a later
 * task; the extra turn lets every listener of that event finish first.
 */
function selectionNoticed(): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      document.removeEventListener('selectionchange', done);
      setTimeout(resolve, 0);
    };
    const timer = setTimeout(done, SELECTION_NOTICED_MS);
    document.addEventListener('selectionchange', done);
  });
}

/**
 * Swap text this extension inserted earlier for `newText`.
 *
 * Finds `oldText` in the composer, selects it, and inserts through the same
 * path as a paste, so the site's editor sees an ordinary replacement of a
 * selection. Returns false — having changed nothing — when `oldText` is not
 * there exactly once: the user edited it, sent it, or the editor reshaped it
 * beyond recognition.
 *
 * `hint` says which copy is meant when the same text is there more than once;
 * see `findInFormControl` and `findTextRange`.
 *
 * A true return means the swap was attempted, not that the editor kept it.
 * Callers that care — all of them — re-read the composer afterwards.
 */
export async function replaceTextCompat(
  element: HTMLElement,
  oldText: string,
  newText: string,
  hint: OccurrenceHint | null = null,
): Promise<boolean> {
  if (isTextFormControl(element)) {
    const found = findInFormControl(element.value, oldText, hint);
    if (!found) return false;
    element.focus();
    try {
      element.setSelectionRange(found.start, found.end);
    } catch {
      // Without a selection the insert would land at the caret and leave the
      // old text in place beside the new. Not attempting it is the safe side.
      return false;
    }
    insertIntoFormControl(element, normalizeLineEnds(newText));
    return true;
  }

  const range = findTextRange(element, oldText, hint);
  if (!range) return false;

  const selection = window.getSelection();
  if (!selection) return false;

  element.focus();
  selection.removeAllRanges();
  selection.addRange(range);
  // Lexical inserts at the selection it last heard of, not at the one on the
  // page. Without this pause the new text would land beside the old.
  await selectionNoticed();
  // Whatever happened meanwhile, only the text meant may be overwritten.
  if (stripIgnorable(selection.toString()) !== stripIgnorable(oldText)) return false;
  // The range excludes whitespace around the old text, so the new text goes
  // in without its own — otherwise each swap would double the surrounding
  // blank lines.
  insertTextCompat(element, trimIgnorable(newText));
  return true;
}
