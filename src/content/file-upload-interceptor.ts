import type { SiteAdapter } from './site-adapters/adapter-interface';
import { fileExtension } from '../shared/file-formats/encoding';
import {
  decidePasteOwner,
  describePaste,
  isReinjecting,
  whileReinjecting,
} from './paste-coordinator';

/** How the files were handed to the page. */
export type UploadEntry = 'input' | 'drop' | 'paste';

/** Files taken out of the page's hands, and what is needed to give some back. */
export interface HeldUpload {
  files: File[];
  entry: UploadEntry;
  /** The file input the files were taken from, for a picker selection. */
  sourceInput: HTMLInputElement | null;
  /** Where the drop or paste landed. */
  eventTarget: EventTarget | null;
  /** A dropped folder was among the items. It is handled as an unsupported type. */
  containsDirectory: boolean;
  /**
   * Where the files were headed, recorded synchronously at the moment they
   * were held. A scan and a review take time, and a chat site swaps
   * conversations without a page load; the files go back to this destination
   * or not at all.
   */
  originUrl: string;
  /** The message box at hold time, or null when the adapter found none. */
  originComposer: HTMLElement | null;
  /**
   * The file input the files would have gone back through at hold time: the
   * source input for a picker selection; for a drop or a paste, the one
   * candidate if there was exactly one, else null.
   */
  targetInputAtHold: HTMLInputElement | null;
}

export type ReinjectOutcome =
  | { status: 'dispatched'; input: HTMLInputElement }
  /** Pasted into the message box: the adapter's `fileHandBack`, used when no single input took them. */
  | { status: 'pasted'; composer: HTMLElement }
  /**
   * `no-input`: no connected file input admits the files.
   * `ambiguous`: several do and nothing says which. Not guessed at.
   * `assign-failed`: the input would not take the files.
   * `destination-changed`: the chat, its message box or its file input is no
   *   longer the one the files were held for. Never attached elsewhere.
   */
  | { status: 'failed'; reason: 'no-input' | 'ambiguous' | 'assign-failed' | 'destination-changed' };

/** The page a held upload belongs to. The fragment is not part of it. */
export function uploadDestinationUrl(): string {
  return window.location.origin + window.location.pathname + window.location.search;
}

export interface FileUploadInterceptorOptions {
  adapter: Pick<SiteAdapter, 'getFileInput'> & Partial<Pick<SiteAdapter, 'getInputElement' | 'fileHandBack'>>;
  /**
   * Whether uploads are held right now: settings are loaded, protection is
   * on, and document upload review is on. Until all three are known to be
   * true, uploads pass through untouched.
   */
  isActive: () => boolean;
  /** Receives every held upload. Called synchronously, inside the event handler. */
  onHeld: (held: HeldUpload) => void;
  /** Put files on an input. Replaceable because jsdom has no `DataTransfer`. */
  assignFiles?: (input: HTMLInputElement, files: readonly File[]) => boolean;
  /**
   * Paste files into the message box. Replaceable because jsdom has neither
   * `DataTransfer` nor a `ClipboardEvent` that carries one. Called with the
   * re-injection flag set, so the guard's own paste listeners let it pass.
   */
  pasteFiles?: (composer: HTMLElement, files: readonly File[]) => boolean;
}

function pasteWithClipboardEvent(composer: HTMLElement, files: readonly File[]): boolean {
  try {
    const transfer = new DataTransfer();
    for (const file of files) transfer.items.add(file);
    if (transfer.files.length !== files.length) return false;
    composer.focus({ preventScroll: true });
    composer.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: transfer }),
    );
    return true;
  } catch {
    return false;
  }
}

function assignWithDataTransfer(input: HTMLInputElement, files: readonly File[]): boolean {
  try {
    const transfer = new DataTransfer();
    for (const file of files) transfer.items.add(file);
    input.files = transfer.files;
    return input.files?.length === files.length;
  } catch {
    return false;
  }
}

/** Whether a file input's `accept` attribute admits a file. An empty `accept` admits anything. */
export function acceptAdmits(accept: string, file: { name: string; type?: string }): boolean {
  const tokens = accept
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return true;

  const extension = fileExtension(file.name);
  const type = (file.type ?? '').toLowerCase();
  return tokens.some((token) => {
    if (token.startsWith('.')) return token === extension;
    if (token.endsWith('/*')) return type.startsWith(token.slice(0, -1));
    return token === type;
  });
}

function composedTarget(event: Event): EventTarget | null {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  return path[0] ?? event.target;
}

function asFileInput(target: EventTarget | null): HTMLInputElement | null {
  const element = target as HTMLInputElement | null;
  if (!element || element.tagName !== 'INPUT' || element.type !== 'file') return null;
  return element;
}

/** Containers that are a place of their own on a page, apart from the chat. */
const ISOLATED_REGIONS = 'aside, nav, dialog, [role="complementary"], [role="dialog"], [aria-modal="true"], form';
const MAIN_REGIONS = 'main, [role="main"]';

/** The connected element a drop or paste landed on, if it landed on one. */
function targetElement(target: EventTarget | null): Element | null {
  const node = target as Node | null;
  if (!node || typeof node.nodeType !== 'number') return null;
  const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  return element?.isConnected ? element : null;
}

/** The parent, stepping out of a shadow root to its host. */
function composedParent(element: Element): Element | null {
  if (element.parentElement) return element.parentElement;
  const root = element.getRootNode?.();
  return root && (root as ShadowRoot).host ? (root as ShadowRoot).host : null;
}

function composedContains(scope: Element, node: Element): boolean {
  for (let current: Element | null = node; current; current = composedParent(current)) {
    if (current === scope) return true;
  }
  return false;
}

function composedClosest(element: Element, selector: string): Element | null {
  for (let current: Element | null = element; current; current = composedParent(current)) {
    if (current.matches(selector)) return current;
  }
  return null;
}

function lowestCommonAncestor(a: Element, b: Element): Element | null {
  for (let current: Element | null = a; current; current = composedParent(current)) {
    if (composedContains(current, b)) return current;
  }
  return null;
}

/** Page text, without what this extension's own light-DOM surfaces say. */
function pageText(): string {
  const body = document.body;
  if (!body) return '';
  let text = '';
  for (const node of Array.from(body.childNodes)) {
    if (node.nodeType === Node.ELEMENT_NODE && (node as Element).id.startsWith('pg-')) continue;
    text += `${node.textContent ?? ''}\n`;
  }
  return text;
}

/**
 * Holds files at the moment the user hands them to the page, and gives back
 * what the review produced through the page's own file input.
 *
 * The listeners are registered synchronously at `document_start`, in the
 * capture phase on `window`, so page scripts cannot win the race once the
 * guard is on. They do nothing until `isActive()` says so: this feature is
 * opt-in, and routing every upload of every user through re-injection to
 * cover the moments before settings load would be the worse trade.
 */
export class FileUploadInterceptor {
  private readonly options: FileUploadInterceptorOptions;
  private readonly assignFiles: (input: HTMLInputElement, files: readonly File[]) => boolean;
  private readonly pasteFiles: (composer: HTMLElement, files: readonly File[]) => boolean;
  /** Inputs emptied during `input`, whose `change` for the same selection is still to come. */
  private readonly awaitingChange = new WeakSet<HTMLInputElement>();
  /**
   * Where the drag now over the page entered without leaving again, as the
   * page itself saw it. Sites draw a drop zone on `dragenter` and take it
   * down once every enter is matched by a leave, or by the drop. A drop that
   * is held never reaches the page, so after one these are the leaves it is
   * still owed.
   */
  private enteredTargets: EventTarget[] = [];
  /** The enters still unmatched when the last drop was held; null once repaid. */
  private owedLeaves: EventTarget[] | null = null;

  constructor(options: FileUploadInterceptorOptions) {
    this.options = options;
    this.assignFiles = options.assignFiles ?? assignWithDataTransfer;
    this.pasteFiles = options.pasteFiles ?? pasteWithClipboardEvent;
  }

  /**
   * Start listening. Call after `PasteInterceptor.start()`: for a clipboard
   * that carries both files and text, the text path has to have decided
   * whether it takes the text before this listener looks.
   */
  start(): void {
    window.addEventListener('input', this.handleInputEvent, true);
    window.addEventListener('change', this.handleInputEvent, true);
    window.addEventListener('drop', this.handleDrop, true);
    window.addEventListener('paste', this.handlePaste, true);
    window.addEventListener('dragenter', this.trackDragEnter, true);
    window.addEventListener('dragleave', this.trackDragLeave, true);
    window.addEventListener('dragend', this.resetDragTracking, true);
  }

  stop(): void {
    window.removeEventListener('input', this.handleInputEvent, true);
    window.removeEventListener('change', this.handleInputEvent, true);
    window.removeEventListener('drop', this.handleDrop, true);
    window.removeEventListener('paste', this.handlePaste, true);
    window.removeEventListener('dragenter', this.trackDragEnter, true);
    window.removeEventListener('dragleave', this.trackDragLeave, true);
    window.removeEventListener('dragend', this.resetDragTracking, true);
    this.enteredTargets = [];
    this.owedLeaves = null;
  }

  // The leaves this guard sends itself are not counted.
  //
  // The element is read from the composed path. Seen from `window`, an enter
  // inside an open shadow root has the root's host as its `target`, and a
  // leave sent to the host later never reaches a drop zone listening inside
  // the root. The first entry of the path is the element the page's own
  // listener saw, which is where the leave it is owed has to go.
  private trackDragEnter = (event: DragEvent): void => {
    if (isReinjecting()) return;
    const target = composedTarget(event);
    if (target) this.enteredTargets.push(target);
  };

  private trackDragLeave = (event: DragEvent): void => {
    if (isReinjecting()) return;
    const index = this.enteredTargets.lastIndexOf(composedTarget(event) as EventTarget);
    // A leave with no enter of its own still matches one: counting sites
    // count it.
    if (index >= 0) this.enteredTargets.splice(index, 1);
    else this.enteredTargets.pop();
  };

  private resetDragTracking = (): void => {
    this.enteredTargets = [];
  };

  private handleInputEvent = (event: Event): void => {
    if (isReinjecting()) return;

    const input = asFileInput(composedTarget(event));
    if (!input) return;

    if (event.type === 'change' && this.awaitingChange.has(input)) {
      // The second event of a selection already held during `input`. The
      // input is empty; the page has nothing to learn from it.
      this.awaitingChange.delete(input);
      event.stopImmediatePropagation();
      return;
    }

    if (!this.options.isActive()) return;

    const files = input.files ? Array.from(input.files) : [];
    if (files.length === 0) return;

    // Clearing the input is the block; stopping propagation is not. `change`
    // does not cross a shadow boundary, so for an input inside a shadow root
    // this listener sees `input` only and the page's own `change` listener
    // still runs — and finds no files. `File` objects stay readable.
    input.value = '';
    event.stopImmediatePropagation();

    if (event.type === 'input') {
      this.awaitingChange.add(input);
      // No `change` may follow (a page that dispatches `input` alone).
      setTimeout(() => this.awaitingChange.delete(input), 0);
    }

    this.options.onHeld({
      files,
      entry: 'input',
      sourceInput: input,
      eventTarget: input,
      containsDirectory: false,
      ...this.destinationNow(),
      targetInputAtHold: input,
    });
  };

  /** The chat and message box in front of the user right now. */
  private destinationNow(): Pick<HeldUpload, 'originUrl' | 'originComposer'> {
    return {
      originUrl: uploadDestinationUrl(),
      originComposer: this.options.adapter.getInputElement?.() ?? null,
    };
  }

  /**
   * The input files that did not come from one would go back through.
   *
   * Where the drop or paste landed decides. A page can have more than one
   * place that takes files — the chat's message box, and beside it a project
   * or knowledge pane, a sidebar, a dialog — and a file dropped on one of
   * them must not come back out of another. So the search starts at the
   * target and works outwards, and it stops at the edge of a region that is
   * not the chat's: no input found there is a failure, and the user is
   * offered the copy to attach by hand. The adapter's hint names the chat's
   * own input and is only ever used for a target that is in the chat.
   *
   * None, or more than one with nothing to tell them apart, is a failure and
   * not a guess.
   */
  private candidateInput(files: readonly File[], eventTarget: EventTarget | null = null): ReinjectOutcome {
    const admits = (input: HTMLInputElement): boolean =>
      files.every((file) => acceptAdmits(input.accept ?? '', file));
    const found = (input: HTMLInputElement): ReinjectOutcome => ({ status: 'dispatched', input });
    const none: ReinjectOutcome = { status: 'failed', reason: 'no-input' };
    const ambiguous: ReinjectOutcome = { status: 'failed', reason: 'ambiguous' };

    const candidates = Array.from(
      document.querySelectorAll<HTMLInputElement>('input[type="file"]'),
    ).filter((input) => !input.disabled && admits(input));
    const hinted = asFileInput(this.options.adapter.getFileInput?.() ?? null);
    const hint = hinted?.isConnected && !hinted.disabled && admits(hinted) ? hinted : null;
    // An input inside a shadow root is not found by the query above.
    if (hint && !candidates.includes(hint)) candidates.push(hint);

    const targetEl = targetElement(eventTarget);
    if (targetEl && targetEl !== document.body && targetEl !== document.documentElement) {
      // A label names its input outright.
      const labelled = asFileInput((composedClosest(targetEl, 'label') as HTMLLabelElement | null)?.control ?? null);
      if (labelled && candidates.includes(labelled)) return found(labelled);

      const composerNow = this.options.adapter.getInputElement?.() ?? null;
      const composer = composerNow?.isConnected ? composerNow : null;

      // A region of its own that the message box is not part of. Whatever is
      // dropped here stays here: its input, or none.
      const isolated = composedClosest(targetEl, ISOLATED_REGIONS);
      if (isolated && !(composer && composedContains(isolated, composer))) {
        for (let scope: Element | null = targetEl; scope; scope = composedParent(scope)) {
          const inScope = candidates.filter((input) => composedContains(scope as Element, input));
          if (inScope.length === 1) return found(inScope[0]);
          if (inScope.length > 1) return ambiguous;
          if (scope === isolated) break;
        }
        return none;
      }

      // Anywhere else: the nearest ancestor that holds an input at all.
      for (let scope: Element | null = targetEl; scope; scope = composedParent(scope)) {
        const inScope = candidates.filter((input) => composedContains(scope as Element, input));
        if (inScope.length === 0) continue;

        const inChat =
          !!composer && (composedContains(composer, targetEl) || composedContains(targetEl, composer));

        if (inScope.length === 1) {
          const chosen = inScope[0];
          if (composer && !inChat) {
            // The only input in reach may be the chat's, with the target in a
            // pane beside the chat that has none of its own. The chat is the
            // smallest region holding both the message box and that input
            // (widened to the page's main area); a target outside it is not
            // the chat, and the chat's input is not its to use.
            const shared = lowestCommonAncestor(composer, chosen);
            const chatRegion = shared ? (composedClosest(shared, MAIN_REGIONS) ?? shared) : null;
            if (chatRegion && !composedContains(chatRegion, targetEl)) return none;
          }
          return found(chosen);
        }

        // Several: the hint may settle it, but only for a target in the chat.
        if (hint && inScope.includes(hint) && composer) {
          const shared = lowestCommonAncestor(composer, hint);
          if (inChat || (shared && composedContains(shared, targetEl))) return found(hint);
        }
        return ambiguous;
      }
      // No ancestor of the target holds an input; fall through to the page.
    }

    // No target to go by: a paste on the page as a whole.
    if (hint) return found(hint);
    if (candidates.length === 1) return found(candidates[0]);
    return candidates.length === 0 ? none : ambiguous;
  }

  private targetInputNow(files: readonly File[], eventTarget: EventTarget | null): HTMLInputElement | null {
    const candidate = this.candidateInput(files, eventTarget);
    return candidate.status === 'dispatched' ? candidate.input : null;
  }

  private handleDrop = (event: DragEvent): void => {
    if (isReinjecting()) return;
    // Every drop ends the drag. Taken here whether or not this one is held.
    const unmatched = this.enteredTargets;
    this.enteredTargets = [];
    if (!this.options.isActive()) return;

    const transfer = event.dataTransfer;
    if (!transfer) return;
    // A drag that carries text and no files is left alone.
    const types = Array.from(transfer.types ?? []);
    if (!types.includes('Files')) return;

    // `DataTransfer` is readable only inside the handler: copy everything out
    // before anything asynchronous happens.
    const allFiles = transfer.files ? Array.from(transfer.files) : [];
    // Chrome lists a dropped folder in `files` too, as a file with no type.
    // It is reported as a folder, never offered as a file of its own: left in,
    // it could be handed to the page as an "unsupported file".
    const directoryIndexes = new Set<number>();
    const directoryNames = new Set<string>();
    let fileItemCount = 0;
    try {
      for (const item of Array.from(transfer.items ?? [])) {
        if (item.kind !== 'file') continue;
        const entry = item.webkitGetAsEntry?.();
        if (entry?.isDirectory) {
          directoryIndexes.add(fileItemCount);
          directoryNames.add(entry.name);
        }
        fileItemCount += 1;
      }
    } catch {
      // Without entry access a folder shows up as a file of no known type,
      // which is handled as unsupported anyway.
    }
    const containsDirectory = directoryIndexes.size > 0;
    // The file items and `files` are the same list in the same order; when the
    // counts disagree, a folder is recognised by its name and missing type.
    const files = !containsDirectory
      ? allFiles
      : fileItemCount === allFiles.length
        ? allFiles.filter((_, index) => !directoryIndexes.has(index))
        : allFiles.filter((file) => !(file.type === '' && directoryNames.has(file.name)));
    if (files.length === 0 && !containsDirectory) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    this.owedLeaves = unmatched;

    const eventTarget = composedTarget(event);
    this.options.onHeld({
      files,
      entry: 'drop',
      sourceInput: null,
      eventTarget,
      containsDirectory,
      ...this.destinationNow(),
      targetInputAtHold: this.targetInputNow(files, eventTarget),
    });
  };

  private handlePaste = (event: ClipboardEvent): void => {
    if (isReinjecting() || !this.options.isActive()) return;

    const paste = describePaste(event);
    const owner = decidePasteOwner(paste, true);
    if (owner === 'text') return;

    if (owner === 'both' && !event.defaultPrevented) {
      // The text path looked first and did not take the text — too short to
      // review, or not aimed at the message box. Holding the files cancels the
      // browser's own insertion, so the text is put back the way the browser
      // would have: as it is, at the caret.
      event.preventDefault();
      try {
        document.execCommand?.('insertText', false, paste.text);
      } catch {
        // Nothing accepts text at the caret; the browser would not have
        // inserted it either.
      }
    } else {
      event.preventDefault();
    }
    event.stopImmediatePropagation();

    const eventTarget = composedTarget(event);
    this.options.onHeld({
      files: paste.fileObjects,
      entry: 'paste',
      sourceInput: null,
      eventTarget,
      containsDirectory: false,
      ...this.destinationNow(),
      targetInputAtHold: this.targetInputNow(paste.fileObjects, eventTarget),
    });
  };

  /**
   * Choose the one input files go back through, before anything is
   * dispatched — and only if the destination is still the one they were held
   * for. A changed URL, a replaced message box or a vanished input all end
   * with nothing attached: the input a new chat offers is never a fallback.
   *
   * A picker selection goes back through the input it was taken from and no
   * other. A drop or a paste goes through the input recorded at hold time,
   * then the adapter's hint, then the only connected file input whose
   * `accept` admits the files.
   */
  /** The chat or its message box is no longer the one the files were held for. */
  private destinationChanged(held: HeldUpload): ReinjectOutcome | null {
    const changed: ReinjectOutcome = { status: 'failed', reason: 'destination-changed' };
    if (uploadDestinationUrl() !== held.originUrl) return changed;
    if (held.originComposer) {
      if (!held.originComposer.isConnected) return changed;
      const composer = this.options.adapter.getInputElement?.() ?? null;
      if (composer && composer !== held.originComposer) return changed;
    }
    return null;
  }

  resolveInput(held: HeldUpload, files: readonly File[]): ReinjectOutcome {
    const changed: ReinjectOutcome = { status: 'failed', reason: 'destination-changed' };
    const moved = this.destinationChanged(held);
    if (moved) return moved;

    if (held.entry === 'input') {
      const source = held.sourceInput;
      if (!source?.isConnected || source.disabled) return changed;
      return { status: 'dispatched', input: source };
    }

    const target = held.targetInputAtHold;
    if (target) {
      if (!target.isConnected) return changed;
      const admitted = files.every((file) => acceptAdmits(target.accept ?? '', file));
      if (!target.disabled && admitted) return { status: 'dispatched', input: target };
    }

    return this.candidateInput(files, held.eventTarget);
  }

  /**
   * Hand files to the page: set them on the chosen input and dispatch `input`
   * and `change`, the route a picker selection takes natively.
   *
   * Exactly one route is attempted per call and there is no second attempt.
   * A dispatch that "worked" cannot be told from one the page ignored, and
   * trying again after one that did work attaches the files twice.
   */
  reinject(held: HeldUpload, files: readonly File[]): ReinjectOutcome {
    if (files.length === 0) return { status: 'failed', reason: 'no-input' };

    // A site whose route back is a paste: the only one tried for its drops and pastes.
    if (this.options.adapter.fileHandBack === 'paste' && held.entry !== 'input') {
      return this.destinationChanged(held) ?? this.pasteIntoComposer(held, files);
    }

    const resolved = this.resolveInput(held, files);
    if (resolved.status !== 'dispatched') return resolved;

    const { input } = resolved;
    if (!this.assignFiles(input, files)) return { status: 'failed', reason: 'assign-failed' };

    whileReinjecting(() => {
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    return resolved;
  }

  /**
   * The way back for a site whose adapter names a paste (ADR-0003: a site's
   * route, never a run-time fallback): paste the files into the message box.
   * Only for a drop or paste that landed in the chat: a file dropped on a
   * pane of its own never comes back out of the chat's message box, so there
   * nothing is attached and the copy is offered.
   */
  private pasteIntoComposer(held: HeldUpload, files: readonly File[]): ReinjectOutcome {
    const none: ReinjectOutcome = { status: 'failed', reason: 'no-input' };
    const composer = this.options.adapter.getInputElement?.() ?? null;
    if (!composer?.isConnected) return none;

    const targetEl = targetElement(held.eventTarget);
    if (targetEl) {
      const isolated = composedClosest(targetEl, ISOLATED_REGIONS);
      if (isolated && !composedContains(isolated, composer)) return none;
    }

    const pasted = whileReinjecting(() => this.pasteFiles(composer, files));
    return pasted ? { status: 'pasted', composer } : { status: 'failed', reason: 'assign-failed' };
  }

  /**
   * Look for evidence on the page that the files were attached: their names in
   * the page's text. Seeing them confirms it. Not seeing them proves nothing —
   * a site may shorten or not show a name — so `false` means "could not
   * confirm", never "failed".
   */
  confirmAttached(names: readonly string[], timeoutMs = 2500, intervalMs = 250): Promise<boolean> {
    // A site may show the name without its extension: Gemini's file card
    // reads "report" for report.csv.
    const shown = (text: string, name: string): boolean => {
      if (text.includes(name)) return true;
      const stem = name.replace(/\.[^.]+$/, '');
      return stem !== name && stem.length >= 3 && text.includes(stem);
    };
    const allVisible = (): boolean => {
      const text = pageText();
      return names.every((name) => shown(text, name));
    };

    return new Promise((resolve) => {
      if (allVisible()) {
        resolve(true);
        return;
      }
      const deadline = Date.now() + timeoutMs;
      const timer = setInterval(() => {
        if (allVisible()) {
          clearInterval(timer);
          resolve(true);
        } else if (Date.now() >= deadline) {
          clearInterval(timer);
          resolve(false);
        }
      }, intervalMs);
    });
  }

  /**
   * Best effort: tell a drop zone the drag is over, so a site that opened an
   * overlay on `dragenter` closes it when the held drop is cancelled.
   */
  /**
   * End the page's own drag after a drop was held. The page never saw the
   * drop, so a drop zone it drew on `dragenter` ("Add anything" on ChatGPT)
   * would stay drawn over the review and after it. Sites take that zone down
   * once each enter they saw is matched by a leave, and some see several:
   * an element removed mid-drag never sends its leave. So the page is sent
   * exactly the leaves it is owed, one for each unmatched enter, on the
   * element that entered — or, when that has left the page, on the element
   * the files were dropped on. Nothing more: one leave too many would leave
   * a counting site below zero, and its zone would not appear next time.
   *
   * The page does not take a drop from this guard: a drop made up by a
   * script is ignored by ChatGPT, and one with no files could mean something
   * to other sites.
   */
  endPageDrag(target: EventTarget | null): void {
    const owed = this.owedLeaves;
    this.owedLeaves = null;
    if (!owed) return;
    const fallback =
      target && (target as Node).isConnected && typeof (target as Element).dispatchEvent === 'function'
        ? (target as Element)
        : document.body;
    // Without a single tracked enter (the drag began before this guard did),
    // one leave is the most that is surely owed.
    const leaves = owed.length > 0 ? [...owed].reverse() : target ? [fallback] : [];
    whileReinjecting(() => {
      for (const leave of leaves) {
        const at = (leave as Node).isConnected ? (leave as Element) : fallback;
        if (!at) continue;
        try {
          const init = { bubbles: true, cancelable: true, composed: true, relatedTarget: null };
          at.dispatchEvent(
            typeof DragEvent === 'function'
              ? new DragEvent('dragleave', {
                  ...init,
                  ...(typeof DataTransfer === 'function' ? { dataTransfer: new DataTransfer() } : {}),
                })
              : new MouseEvent('dragleave', init),
          );
        } catch {
          // Best effort only.
        }
      }
    });
  }


}
