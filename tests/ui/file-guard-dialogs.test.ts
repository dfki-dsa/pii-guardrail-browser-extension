/** @jest-environment jsdom */

import {
  downloadFile,
  showFileFailureDialog,
  showFileNotice,
  showUnsupportedFileDialog,
} from '../../src/ui/file-guard-dialogs/file-guard-dialogs';
import { ScanningIndicator } from '../../src/ui/scanning-indicator/scanning-indicator';

const originalAttachShadow = HTMLElement.prototype.attachShadow;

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
  jest.restoreAllMocks();
});

function dialogRoot(): ShadowRoot {
  return document.getElementById('pg-file-guard-dialog-host')!.shadowRoot as ShadowRoot;
}

function press(action: string): void {
  (dialogRoot().querySelector(`#pg-file-dialog-${action}`) as HTMLButtonElement).click();
}

describe('unsupported-file dialog', () => {
  test('names the file, says it is not reviewed, and offers exactly two choices', () => {
    void showUnsupportedFileDialog({
      names: ['report.pdf'],
      kind: 'document',
      reason: 'this file type is not reviewed yet',
      theme: 'dark',
    });
    const root = dialogRoot();

    expect(HTMLElement.prototype.attachShadow).toHaveBeenCalledWith({ mode: 'closed' });
    expect(root.querySelector('h2')?.textContent).toBe('Privacy Guardrail can’t review report.pdf yet.');
    expect(root.textContent).toContain('exactly as it is');
    expect(Array.from(root.querySelectorAll('button')).map((button) => button.textContent)).toEqual([
      'Cancel',
      'Upload without review',
    ]);
    expect(root.querySelector('label')?.textContent).toBe('Remember my choice for unsupported documents');
  });

  test('images are remembered apart from documents', () => {
    void showUnsupportedFileDialog({ names: ['a.png', 'b.png', 'c.png'], kind: 'image', reason: 'x', theme: 'light' });

    expect(dialogRoot().querySelector('label')?.textContent).toBe('Remember my choice for images');
    expect(dialogRoot().querySelector('h2')?.textContent).toContain('a.png and 2 more');
  });

  test('resolves with the choice and whether to remember it', async () => {
    const upload = showUnsupportedFileDialog({ names: ['report.pdf'], kind: 'document', reason: 'x', theme: 'dark' });
    (dialogRoot().querySelector('.remember') as HTMLInputElement).checked = true;
    press('upload-unreviewed');
    await expect(upload).resolves.toEqual({ decision: 'upload-unreviewed', remember: true });

    const cancel = showUnsupportedFileDialog({ names: ['report.pdf'], kind: 'document', reason: 'x', theme: 'dark' });
    press('cancel');
    await expect(cancel).resolves.toEqual({ decision: 'cancel', remember: false });
    expect(document.getElementById('pg-file-guard-dialog-host')).toBeNull();
  });

  test('closing with Escape uploads nothing and remembers nothing, even with the box ticked', async () => {
    const result = showUnsupportedFileDialog({ names: ['report.pdf'], kind: 'document', reason: 'x', theme: 'dark' });
    (dialogRoot().querySelector('.remember') as HTMLInputElement).checked = true;

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

    await expect(result).resolves.toEqual({ decision: 'cancel', remember: false });
  });

  test('a file name is shown as text, not parsed as markup', () => {
    void showUnsupportedFileDialog({ names: ['<img src=x onerror=1>.pdf'], kind: 'document', reason: 'x', theme: 'dark' });

    expect(dialogRoot().querySelector('img')).toBeNull();
    expect(dialogRoot().querySelector('h2')?.textContent).toContain('<img src=x onerror=1>.pdf');
  });
});

describe('failure dialog', () => {
  function labels(): string[] {
    return Array.from(dialogRoot().querySelectorAll('button')).map((button) => button.textContent ?? '');
  }

  test('a failed scan offers retry, upload original and cancel', async () => {
    const result = showFileFailureDialog({ kind: 'scan-failed', name: 'a.csv', canUploadOriginal: true, theme: 'dark' });

    expect(dialogRoot().querySelector('h2')?.textContent).toBe('a.csv could not be scanned.');
    expect(dialogRoot().textContent).toContain('was not reviewed and has not been uploaded');
    expect(labels()).toEqual(['Cancel', 'Upload original', 'Retry']);
    press('retry');
    await expect(result).resolves.toBe('retry');
  });

  test('a failed rebuild explains why and has no retry', async () => {
    const result = showFileFailureDialog({
      kind: 'rebuild-failed',
      name: 'a.json',
      detail: 'Two different keys in one object would both become "[PERSON_1]".',
      canUploadOriginal: true,
      theme: 'dark',
    });

    expect(dialogRoot().textContent).toContain('Two different keys in one object');
    expect(labels()).toEqual(['Cancel', 'Upload original']);
    press('upload-original');
    await expect(result).resolves.toBe('upload-original');
  });

  test('a failed hand-back offers the sanitized copy and no way to upload', async () => {
    const result = showFileFailureDialog({ kind: 'reinject-failed', name: 'a.csv', canSaveCopy: true, theme: 'dark' });

    expect(labels()).toEqual(['Cancel', 'Save sanitized copy']);
    press('save-copy');
    await expect(result).resolves.toBe('save-copy');
  });

  test('a replacement clash offers the sanitized copy and no way to upload', async () => {
    const result = showFileFailureDialog({
      kind: 'token-clash',
      name: 'a.csv',
      detail: 'Affected: [EMAIL_1]. Save the sanitized copy and attach it in a chat in a new tab.',
      canSaveCopy: true,
      theme: 'dark',
    });

    expect(dialogRoot().textContent).toContain('a.csv was not uploaded.');
    expect(dialogRoot().textContent).toContain('Nothing has been uploaded.');
    expect(dialogRoot().textContent).toContain('in a new tab');
    expect(labels()).toEqual(['Cancel', 'Save sanitized copy']);
    press('save-copy');
    await expect(result).resolves.toBe('save-copy');
  });

  test('closing any failure dialog is cancel', async () => {
    const result = showFileFailureDialog({ kind: 'scan-failed', name: 'a.csv', canUploadOriginal: true, theme: 'dark' });

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

    await expect(result).resolves.toBe('cancel');
  });

  test('an extension reload asks for a refresh and offers nothing else', () => {
    void showFileFailureDialog({ kind: 'extension-reloaded', name: 'a.csv', theme: 'dark' });

    expect(dialogRoot().textContent).toContain('Refresh this page');
    expect(labels()).toEqual(['Cancel']);
  });
});

describe('notice', () => {
  function noticeRoot(): ShadowRoot | null {
    return document.getElementById('pg-file-guard-notice-host')?.shadowRoot ?? null;
  }

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('does not block the page and goes away by itself', () => {
    showFileNotice({ message: '✓ No personal data found in a.csv', theme: 'dark' });

    expect(noticeRoot()?.textContent).toContain('No personal data found in a.csv');
    expect(noticeRoot()?.querySelector('.backdrop')).toBeNull();
    jest.advanceTimersByTime(6000);
    expect(noticeRoot()).toBeNull();
  });

  test('with an action it stays until closed, and the action can be used', () => {
    const onAction = jest.fn();
    showFileNotice({
      message: 'Couldn’t confirm that a.csv was attached.',
      actionLabel: 'Save sanitized copy',
      onAction,
      theme: 'dark',
    });
    jest.advanceTimersByTime(60_000);

    const action = noticeRoot()?.querySelector('#pg-file-notice-action-btn') as HTMLButtonElement;
    expect(action.textContent).toBe('Save sanitized copy');
    action.click();
    expect(onAction).toHaveBeenCalledTimes(1);

    (noticeRoot()?.querySelector('#pg-file-notice-close-btn') as HTMLButtonElement).click();
    expect(noticeRoot()).toBeNull();
  });
});

describe('downloadFile', () => {
  test('saves through a download link on a blob URL and revokes the URL afterwards', () => {
    jest.useFakeTimers();
    const createObjectURL = jest.fn(() => 'blob:pg-test');
    const revokeObjectURL = jest.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const clicked: Array<{ href: string; download: string }> = [];
    jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) {
      clicked.push({ href: this.getAttribute('href') ?? '', download: this.download });
    });

    const blob = new Blob(['name\n[PERSON_1]\n'], { type: 'text/csv' });
    downloadFile(blob, 'contacts.csv');

    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(clicked).toEqual([{ href: 'blob:pg-test', download: 'contacts.csv' }]);
    expect(document.querySelector('a')).toBeNull();
    expect(revokeObjectURL).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1000);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:pg-test');
    jest.useRealTimers();
  });
});

describe('ScanningIndicator progress', () => {
  function label(): string {
    const host = document.getElementById('pg-scanning-indicator-host') as HTMLElement;
    return host.shadowRoot?.querySelector('.pg-label')?.textContent ?? '';
  }

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('shows the part being scanned, by file name', () => {
    const indicator = new ScanningIndicator();
    indicator.start();

    indicator.setProgress(0, 12, 'report.csv');
    expect(label()).toBe('Scanning report.csv (part 1 of 12)');
    indicator.setProgress(2, 12, 'report.csv');
    expect(label()).toBe('Scanning report.csv (part 3 of 12)');
    indicator.setProgress(12, 12, 'report.csv');
    expect(label()).toBe('Scanning report.csv (part 12 of 12)');
    indicator.stop();
  });

  test('a single-part scan shows no part count', () => {
    const indicator = new ScanningIndicator();
    indicator.start();

    indicator.setProgress(0, 1, 'note.txt');

    expect(label()).toBe('Scanning note.txt');
    indicator.stop();
  });

  test('progress is not replaced by the time-based "Still scanning"', () => {
    const indicator = new ScanningIndicator();
    indicator.start();
    indicator.setProgress(4, 31, 'big.json');

    jest.advanceTimersByTime(20_000);

    expect(label()).toBe('Scanning big.json (part 5 of 31)');
    indicator.stop();
  });

  test('without progress the indicator behaves as it always has', () => {
    const indicator = new ScanningIndicator();
    indicator.start();
    expect(label()).toBe('Scanning for personal data');

    jest.advanceTimersByTime(2000);

    expect(label()).toBe('Still scanning');
    indicator.stop();
  });
});
