/** @jest-environment jsdom */

import '../helpers/jsdom-globals';
import { parseDocument } from '../../src/shared/file-formats';
import { findManualSpans } from '../../src/shared/file-review/review-groups';
import type { PiiSpan } from '../../src/shared/message-types';
import { showFileFailureDialog, showUnsupportedFileDialog } from '../../src/ui/file-guard-dialogs/file-guard-dialogs';
import { FileReviewOverlay, type FileReviewDecision } from '../../src/ui/file-review-overlay/file-review-overlay';
import { ReviewOverlay } from '../../src/ui/overlay/overlay';
import { CancelDecisionDialog } from '../../src/ui/cancel-decision-dialog/cancel-decision-dialog';
import { isCoveredByLaterModal } from '../../src/ui/shared/modal-stack';

/**
 * A paste review and a file review can be on the page together. They share
 * one keyboard, and the paste review's shortcuts are bound to the document:
 * these tests are about a key meant for the dialog in front never deciding
 * the one behind.
 */

const REVIEW = 'pg-review-overlay-host';
const FILE_REVIEW = 'pg-file-review-host';
const DIALOG = 'pg-file-guard-dialog-host';
const CANCEL_DIALOG = 'pg-cancel-decision-dialog-host';

const originalAttachShadow = HTMLElement.prototype.attachShadow;
const openOverlays: Array<{ destroy: () => void }> = [];

beforeEach(() => {
  document.body.replaceChildren();
  jest.spyOn(HTMLElement.prototype, 'attachShadow').mockImplementation(function open(
    this: HTMLElement,
    init: ShadowRootInit,
  ): ShadowRoot {
    return originalAttachShadow.call(this, { ...init, mode: 'open' });
  });
});

afterEach(() => {
  // Each one listens on the document until it is closed.
  for (const overlay of openOverlays.splice(0)) overlay.destroy();
  // A dialog left open is answered, not just removed: that is what takes its
  // Escape listener off the document.
  const leftOpen = document.getElementById(DIALOG)?.shadowRoot?.querySelector('#pg-file-dialog-cancel');
  (leftOpen as HTMLButtonElement | null | undefined)?.click();
  const question = document.getElementById(CANCEL_DIALOG)?.shadowRoot?.querySelector('.secondary');
  (question as HTMLButtonElement | null | undefined)?.click();
  jest.restoreAllMocks();
});

const spans: PiiSpan[] = [
  { start: 0, end: 3, entity_type: 'PERSON', score: 0.99, text: 'Ada', source: 'manual' },
];

function openPasteReview() {
  const callbacks = {
    onConfirm: jest.fn(),
    onPasteOriginal: jest.fn(),
    onCancel: jest.fn(),
    onFeedback: jest.fn(),
    onAddToAllowlist: jest.fn(),
    onEditDetails: jest.fn(),
  };
  const overlay = new ReviewOverlay('Ada secret', spans, callbacks, 0.5);
  overlay.show();
  openOverlays.push(overlay);
  return callbacks;
}

function openFileReview(): { decision: Promise<FileReviewDecision>; shadow: ShadowRoot; settled: () => boolean } {
  const doc = parseDocument('txt', 'Call Jane Doe.');
  const overlay = new FileReviewOverlay(
    {
      fileName: 'note.txt',
      format: 'txt',
      fallbackPlainText: false,
      nerParticipated: true,
      segments: doc.segments,
      spans: findManualSpans(doc.segments, 'Jane Doe', 'PERSON', []).map((span) => ({
        ...span,
        source: 'ner' as const,
        score: 0.9,
        selectedByDefault: true,
      })),
      replacementMode: 'placeholder',
      vaultEnabled: false,
    },
    { preview: () => ({ ok: true, filename: 'note.txt', newIdentities: 0, typeChanges: 0, formulaGuarded: 0 }) },
  );
  openOverlays.push(overlay);
  let settled = false;
  const decision = overlay.show().then((result) => {
    settled = true;
    return result;
  });
  const shadow = document.getElementById(FILE_REVIEW)!.shadowRoot as ShadowRoot;
  return { decision, shadow, settled: () => settled };
}

/** A key pressed on `target`, travelling the way a real one does. */
function press(target: EventTarget, key: string): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, composed: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

describe('a file review open over a paste review', () => {
  test('Enter inside the file review does not confirm the paste review', async () => {
    const paste = openPasteReview();
    const file = openFileReview();

    press(file.shadow.querySelector('#pg-file-cancel-btn')!, 'Enter');
    press(file.shadow.querySelector('.panel')!, 'Enter');
    await flush();

    expect(paste.onConfirm).not.toHaveBeenCalled();
    expect(paste.onCancel).not.toHaveBeenCalled();
    expect(document.getElementById(REVIEW)).not.toBeNull();
    expect(document.getElementById(FILE_REVIEW)).not.toBeNull();
    expect(file.settled()).toBe(false);
  });

  test('Enter that reaches the document anyway is still not the paste review’s', async () => {
    // Focus can end up outside both dialogs: a click on the page behind, a
    // site that takes focus back. The paste review must see it is covered.
    const paste = openPasteReview();
    openFileReview();

    const onDocument = press(document, 'Enter');
    const onBody = press(document.body, 'Enter');
    await flush();

    expect(paste.onConfirm).not.toHaveBeenCalled();
    expect(onDocument.defaultPrevented).toBe(false);
    expect(onBody.defaultPrevented).toBe(false);
    expect(document.getElementById(REVIEW)).not.toBeNull();
  });

  test.each([
    ['inside the file review', (shadow: ShadowRoot): EventTarget => shadow.querySelector('#pg-file-confirm-btn')!],
    ['on the page', (): EventTarget => document.body],
    ['on the document', (): EventTarget => document],
  ])('Escape %s cancels the file review only; a second Escape cancels the paste review', async (_where, target) => {
    const paste = openPasteReview();
    const file = openFileReview();

    press(target(file.shadow), 'Escape');

    await expect(file.decision).resolves.toEqual({ action: 'cancel' });
    expect(document.getElementById(FILE_REVIEW)).toBeNull();
    expect(paste.onCancel).not.toHaveBeenCalled();
    expect(document.getElementById(REVIEW)).not.toBeNull();

    press(document.body, 'Escape');

    expect(paste.onCancel).toHaveBeenCalledTimes(1);
    expect(document.getElementById(REVIEW)).toBeNull();
  });

  test('once the file review is closed, Enter is the paste review’s again', async () => {
    const paste = openPasteReview();
    const file = openFileReview();
    (file.shadow.querySelector('#pg-file-cancel-btn') as HTMLButtonElement).click();
    await file.decision;

    press(document.body, 'Enter');

    expect(paste.onConfirm).toHaveBeenCalledTimes(1);
  });

  test('typing Enter in the file review’s own text field adds the text and goes no further', async () => {
    const paste = openPasteReview();
    const file = openFileReview();
    const field = file.shadow.querySelector('.pgfr-add input[type="text"]') as HTMLInputElement;
    field.value = 'Call';

    press(field, 'Enter');
    await flush();

    expect(file.shadow.querySelector('.pgfr-add-status')?.textContent).toContain('Added 1 occurrence');
    expect(paste.onConfirm).not.toHaveBeenCalled();
    expect(file.settled()).toBe(false);
  });
});

describe('a paste review open over a file review', () => {
  // The other way round: the file review was there first and the paste
  // review is drawn on top of it. The keyboard is the paste review's now.
  function stacked() {
    const file = openFileReview();
    const paste = openPasteReview();
    return { file, paste };
  }

  test.each([
    ['on the page', (): EventTarget => document.body],
    ['on the document', (): EventTarget => document],
    ['where focus was left, inside the file review', (shadow: ShadowRoot): EventTarget => shadow.querySelector('#pg-file-cancel-btn')!],
  ])('Enter %s confirms the paste review and only the paste review', async (_where, target) => {
    const { file, paste } = stacked();

    const event = press(target(file.shadow), 'Enter');
    await flush();

    expect(paste.onConfirm).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
    expect(document.getElementById(REVIEW)).toBeNull();
    expect(document.getElementById(FILE_REVIEW)).not.toBeNull();
    expect(file.settled()).toBe(false);
  });

  test.each([
    ['on the page', (): EventTarget => document.body],
    ['on the document', (): EventTarget => document],
    ['where focus was left, inside the file review', (shadow: ShadowRoot): EventTarget => shadow.querySelector('#pg-file-cancel-btn')!],
  ])('Escape %s cancels the paste review only; a second Escape cancels the file review', async (_where, target) => {
    const { file, paste } = stacked();

    press(target(file.shadow), 'Escape');
    await flush();

    expect(paste.onCancel).toHaveBeenCalledTimes(1);
    expect(document.getElementById(REVIEW)).toBeNull();
    // The dialog underneath did not take the key, and did not swallow it.
    expect(document.getElementById(FILE_REVIEW)).not.toBeNull();
    expect(file.settled()).toBe(false);

    press(document.body, 'Escape');

    await expect(file.decision).resolves.toEqual({ action: 'cancel' });
    expect(document.getElementById(FILE_REVIEW)).toBeNull();
    expect(paste.onCancel).toHaveBeenCalledTimes(1);
  });

  test('a file question underneath a paste review waits its turn the same way', async () => {
    const answer = showUnsupportedFileDialog({ names: ['report.pdf'], kind: 'document', reason: 'x', theme: 'dark' });
    let answered = false;
    void answer.then(() => {
      answered = true;
    });
    const paste = openPasteReview();

    press(document.body, 'Escape');
    await flush();

    expect(paste.onCancel).toHaveBeenCalledTimes(1);
    expect(answered).toBe(false);
    expect(document.getElementById(DIALOG)).not.toBeNull();

    press(document.body, 'Escape');

    await expect(answer).resolves.toEqual({ decision: 'cancel', remember: false });
  });
});

describe('the "scan canceled" question and a paste review', () => {
  function cancelDialogRoot(): ShadowRoot {
    return document.getElementById(CANCEL_DIALOG)!.shadowRoot as ShadowRoot;
  }

  test('over a paste review: Enter on its button and Escape are its own', async () => {
    const paste = openPasteReview();
    const answer = new CancelDecisionDialog('dark').show();

    press(cancelDialogRoot().querySelector('.secondary')!, 'Enter');
    press(document.body, 'Enter');
    await flush();
    expect(paste.onConfirm).not.toHaveBeenCalled();
    expect(document.getElementById(CANCEL_DIALOG)).not.toBeNull();

    press(document.body, 'Escape');

    await expect(answer).resolves.toEqual({ decision: 'drop', remember: false, dismissed: true });
    expect(paste.onCancel).not.toHaveBeenCalled();
    expect(document.getElementById(REVIEW)).not.toBeNull();
  });

  test('under a paste review: Escape goes to the paste review, and Tab is not trapped below', async () => {
    const answer = new CancelDecisionDialog('dark').show();
    let answered = false;
    void answer.then(() => {
      answered = true;
    });
    const paste = openPasteReview();

    const tab = press(document.body, 'Tab');
    press(document.body, 'Escape');
    await flush();

    expect(tab.defaultPrevented).toBe(false);
    expect(paste.onCancel).toHaveBeenCalledTimes(1);
    expect(answered).toBe(false);

    press(document.body, 'Escape');
    await expect(answer).resolves.toEqual({ decision: 'drop', remember: false, dismissed: true });
  });

  test('over a file review: Escape answers the question and leaves the file review open', async () => {
    const file = openFileReview();
    const answer = new CancelDecisionDialog('dark').show();

    press(file.shadow.querySelector('#pg-file-cancel-btn')!, 'Escape');

    await expect(answer).resolves.toEqual({ decision: 'drop', remember: false, dismissed: true });
    expect(file.settled()).toBe(false);
    expect(document.getElementById(FILE_REVIEW)).not.toBeNull();
  });
});

describe('isCoveredByLaterModal', () => {
  function hostWithId(id: string): HTMLElement {
    const host = document.createElement('div');
    host.id = id;
    return host;
  }

  test('the dialog mounted last covers the ones before it, and is covered by none', () => {
    const first = hostWithId('pg-file-review-host');
    const second = hostWithId('pg-review-overlay-host');
    document.body.append(first, second);

    expect(isCoveredByLaterModal(first)).toBe(true);
    expect(isCoveredByLaterModal(second)).toBe(false);
  });

  test.each([
    'pg-review-overlay-host',
    'pg-file-review-host',
    'pg-file-guard-dialog-host',
    'pg-cancel-decision-dialog-host',
    'pg-critical-local-ai-modal-host',
  ])('#%s counts as a dialog', (id) => {
    const under = hostWithId('pg-file-review-host');
    document.body.append(under, hostWithId(id));

    expect(isCoveredByLaterModal(under)).toBe(true);
  });

  test.each(['pg-scanning-indicator-host', 'pg-file-guard-notice-host', 'pg-page-status-chip-host', 'pg-auto-mode-toast-host'])(
    '#%s is not a dialog: a notice or an indicator covers nothing',
    (id) => {
      const dialog = hostWithId('pg-file-review-host');
      document.body.append(dialog, hostWithId(id));

      expect(isCoveredByLaterModal(dialog)).toBe(false);
    },
  );

  test('a dialog that is not on the page is not covered, and covers nothing', () => {
    const offPage = hostWithId('pg-review-overlay-host');
    const onPage = hostWithId('pg-file-review-host');
    document.body.append(onPage);

    expect(isCoveredByLaterModal(offPage)).toBe(false);
    expect(isCoveredByLaterModal(onPage)).toBe(false);
  });

  test('once the dialog on top is gone, the one underneath is on top again', () => {
    const first = hostWithId('pg-file-guard-dialog-host');
    const second = hostWithId('pg-cancel-decision-dialog-host');
    document.body.append(first, second);
    expect(isCoveredByLaterModal(first)).toBe(true);

    second.remove();

    expect(isCoveredByLaterModal(first)).toBe(false);
  });
});

describe('focus', () => {
  test('moves into the file review when it opens and back where it was when it closes', async () => {
    const box = document.createElement('textarea');
    document.body.append(box);
    box.focus();
    expect(document.activeElement).toBe(box);

    const file = openFileReview();

    expect(file.shadow.activeElement).toBe(file.shadow.querySelector('#pg-file-cancel-btn'));
    expect(document.activeElement).toBe(document.getElementById(FILE_REVIEW));

    press(document, 'Escape');
    await file.decision;

    expect(document.activeElement).toBe(box);
  });

  test('is not handed back to something that has left the page', async () => {
    const box = document.createElement('textarea');
    document.body.append(box);
    box.focus();
    const file = openFileReview();
    box.remove();

    press(document, 'Escape');
    await file.decision;

    expect(document.activeElement).not.toBe(box);
  });
});

describe('a file question open over a paste review', () => {
  function dialogShadow(): ShadowRoot {
    return document.getElementById(DIALOG)!.shadowRoot as ShadowRoot;
  }

  test('Enter on a button of the unsupported-file dialog does not confirm the paste review', async () => {
    const paste = openPasteReview();
    void showUnsupportedFileDialog({ names: ['report.pdf'], kind: 'document', reason: 'x', theme: 'dark' });

    press(dialogShadow().querySelector('#pg-file-dialog-cancel')!, 'Enter');
    press(document.body, 'Enter');
    await flush();

    expect(paste.onConfirm).not.toHaveBeenCalled();
    expect(document.getElementById(REVIEW)).not.toBeNull();
    expect(document.getElementById(DIALOG)).not.toBeNull();
  });

  test('Escape closes the unsupported-file dialog as "cancel" and leaves the paste review open', async () => {
    const paste = openPasteReview();
    const answer = showUnsupportedFileDialog({ names: ['report.pdf'], kind: 'document', reason: 'x', theme: 'dark' });

    press(document.body, 'Escape');

    await expect(answer).resolves.toEqual({ decision: 'cancel', remember: false });
    expect(document.getElementById(DIALOG)).toBeNull();
    expect(paste.onCancel).not.toHaveBeenCalled();
    expect(document.getElementById(REVIEW)).not.toBeNull();
  });

  test('the same holds for a failure dialog', async () => {
    const paste = openPasteReview();
    const answer = showFileFailureDialog({ kind: 'scan-failed', name: 'a.txt', canUploadOriginal: true, theme: 'light' });

    press(dialogShadow().querySelector('#pg-file-dialog-retry')!, 'Enter');
    await flush();
    expect(paste.onConfirm).not.toHaveBeenCalled();
    expect(document.getElementById(DIALOG)).not.toBeNull();

    press(dialogShadow().querySelector('#pg-file-dialog-retry')!, 'Escape');

    await expect(answer).resolves.toBe('cancel');
    expect(paste.onCancel).not.toHaveBeenCalled();
    expect(document.getElementById(REVIEW)).not.toBeNull();
  });
});

describe('a paste review on its own', () => {
  test('keeps its shortcuts: nothing covers it', () => {
    const paste = openPasteReview();

    const event = press(document.body, 'Enter');

    expect(paste.onConfirm).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  test('is not covered by a dialog that was opened and closed before it', async () => {
    const answer = showUnsupportedFileDialog({ names: ['report.pdf'], kind: 'document', reason: 'x', theme: 'dark' });
    press(document.body, 'Escape');
    await answer;
    const paste = openPasteReview();

    press(document.body, 'Escape');

    expect(paste.onCancel).toHaveBeenCalledTimes(1);
  });

  test('of two paste reviews, only the one on top answers', () => {
    const first = openPasteReview();
    const second = openPasteReview();

    press(document.body, 'Enter');

    expect(second.onConfirm).toHaveBeenCalledTimes(1);
    expect(first.onConfirm).not.toHaveBeenCalled();
  });
});

describe('a dialog the page takes away', () => {
  test('a file review removed by the page is answered as cancel, so nothing waits on it', async () => {
    const file = openFileReview();

    document.getElementById(FILE_REVIEW)!.remove();
    await flush();

    expect(file.settled()).toBe(true);
    await expect(file.decision).resolves.toEqual({ action: 'cancel' });
  });

  test('a file review survives when the page re-renders other parts of the body', async () => {
    const file = openFileReview();

    const node = document.createElement('div');
    document.body.append(node);
    node.remove();
    await flush();

    expect(file.settled()).toBe(false);
    press(document, 'Escape');
    await expect(file.decision).resolves.toEqual({ action: 'cancel' });
  });

  test('a file question removed by the page is answered as cancel', async () => {
    const answer = showUnsupportedFileDialog({ names: ['a.pdf'], kind: 'document', reason: 'x', theme: 'dark' });

    document.getElementById(DIALOG)!.remove();

    await expect(answer).resolves.toEqual({ decision: 'cancel', remember: false });
  });

  test('a page that replaces the whole body still releases the file review', async () => {
    const file = openFileReview();

    document.documentElement.replaceChild(document.createElement('body'), document.body);
    await flush();

    await expect(file.decision).resolves.toEqual({ action: 'cancel' });
  });
});
