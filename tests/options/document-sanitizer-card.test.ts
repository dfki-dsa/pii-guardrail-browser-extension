/** @jest-environment jsdom */

import '../helpers/jsdom-globals';
import { createSanitizerSaver, type SanitizerSaveDeps } from '../../src/options/document-sanitizer-save';
import { DEFAULT_SETTINGS } from '../../src/shared/constants';
import type { SegmentSpan } from '../../src/shared/file-formats';
import { prepareFileFromBytes, sanitizePreparedFile, type PreparedFile } from '../../src/shared/file-review/file-pipeline';
import { findManualSpans } from '../../src/shared/file-review/review-groups';
import {
  cloneVaultData,
  emptyVaultData,
  upsertEntity,
  type IdentityVaultData,
  type VaultTransactionResult,
  type VaultTransactionStep,
} from '../../src/shared/identity-vault';
import { mountFileReview, type FileReviewHandle } from '../../src/ui/file-review-overlay/file-review-view';

/**
 * The standalone sanitizer's "Download sanitized file", which reads and
 * writes the identity vault before it saves anything. Jest cannot mount the
 * Svelte card, so this wires the same three parts the card wires — the real
 * review, the real saver, a vault whose reads and writes can be held open —
 * in the way `DocumentSanitizerCard.svelte` does.
 */

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function readText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

function prepare(name: string, text: string): PreparedFile {
  const bytes = new TextEncoder().encode(text);
  const result = prepareFileFromBytes({ name, type: 'text/plain', size: bytes.length, lastModified: 1 }, bytes);
  if (result.kind !== 'ready') throw new Error(`expected a readable file, got ${result.kind}`);
  return result.file;
}

function card(options: { vaultOn?: boolean } = {}) {
  const settings = { ...DEFAULT_SETTINGS, identityVaultEnabled: options.vaultOn ?? true };
  const host = document.createElement('div');
  document.body.append(host);

  /** What storage holds. */
  let stored = emptyVaultData();
  /** Held open, the vault read does not return; the same for the write. */
  let readGate: Deferred | null = null;
  let writeGate: Deferred | null = null;
  /** Vaults another tab stores between this page's read and its write, in turn. */
  const otherTabWrites: IdentityVaultData[] = [];
  let reads = 0;
  let commits = 0;

  const transactVault = async <T,>(
    apply: (latest: IdentityVaultData) => VaultTransactionStep<T>,
  ): Promise<VaultTransactionResult<T>> => {
    reads += 1;
    await readGate?.promise;
    for (;;) {
      const base = stored;
      const step = apply(cloneVaultData(base));
      if (!step.ok) return { committed: false, value: step.value };
      await writeGate?.promise;
      const intruder = otherTabWrites.shift();
      if (intruder) {
        // Storage is no longer what `apply` was given: refused, applied again.
        stored = intruder;
        continue;
      }
      commits += 1;
      stored = step.vault;
      return { committed: true, vault: step.vault, value: step.value };
    }
  };

  const downloads: Array<{ name: string; blob: Blob }> = [];
  const said: Array<{ text: string; tone: string }> = [];
  let review: FileReviewHandle | null = null;

  // As in the card: closing a review invalidates whatever save it started.
  function closeReview(): void {
    saver.invalidate();
    review?.destroy();
    review = null;
    host.replaceChildren();
  }

  const deps: SanitizerSaveDeps = {
    vaultEnabled: () => settings.identityVaultEnabled,
    transactVault,
    download: (blob, name) => downloads.push({ name, blob }),
    say: (text, tone = 'info') => said.push({ text, tone }),
    closeReview,
  };
  const saver = createSanitizerSaver(deps);

  /** Choose a file: what `handleFile` does once the scan has finished. */
  function choose(name: string, text: string, needle = 'Jane Doe'): PreparedFile {
    closeReview();
    const prepared = prepare(name, text);
    const spans: SegmentSpan[] = findManualSpans(prepared.segments, needle, 'PERSON', []).map((span) => ({
      ...span,
      source: 'ner' as const,
      score: 0.9,
      selectedByDefault: true,
    }));
    review = mountFileReview(
      host,
      {
        fileName: prepared.name,
        format: prepared.format,
        fallbackPlainText: prepared.doc.fallbackPlainText,
        nerParticipated: true,
        segments: prepared.segments,
        spans,
        replacementMode: settings.defaultReplacementMode,
        vaultEnabled: settings.identityVaultEnabled,
      },
      {
        preview: (selected) => {
          const trial = sanitizePreparedFile(prepared, selected, {
            ...(settings.identityVaultEnabled ? { vault: stored } : {}),
            defaultMode: settings.defaultReplacementMode,
            entityMap: saver.entityMap(),
          });
          return trial.ok
            ? { ok: true, filename: trial.filename, newIdentities: trial.recordsCreated.length, typeChanges: 0, formulaGuarded: 0 }
            : { ok: false, reason: trial.reason, filename: prepared.name, newIdentities: 0, typeChanges: 0, formulaGuarded: 0 };
        },
        onConfirm: (selected) => {
          void saver.confirm(prepared, selected, settings);
        },
        onUploadOriginal: closeReview,
        onCancel: closeReview,
      },
      { confirm: 'Download sanitized file', original: null, cancel: 'Close' },
    );
    saver.attach(review);
    return prepared;
  }

  const button = (id: string): HTMLButtonElement | null => host.querySelector<HTMLButtonElement>(`#${id}`);

  return {
    saver,
    choose,
    closeReview,
    host,
    downloads,
    said,
    confirmButton: () => button('pg-file-confirm-btn'),
    clickConfirm: () => button('pg-file-confirm-btn')!.click(),
    clickClose: () => button('pg-file-cancel-btn')!.click(),
    reviewedFile: () => host.querySelector('.pgfr-facts dd')?.textContent ?? null,
    stored: () => stored,
    counts: () => ({ reads, commits }),
    holdRead: () => (readGate = deferred()),
    holdWrite: () => (writeGate = deferred()),
    release: () => {
      readGate?.resolve();
      writeGate?.resolve();
      readGate = null;
      writeGate = null;
    },
    anotherTabStores: (vault: IdentityVaultData) => otherTabWrites.push(vault),
  };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('standalone sanitizer: saving', () => {
  test('saves the vault, then the file, and closes the review', async () => {
    const c = card();
    c.choose('a.txt', 'Call Jane Doe.');

    c.clickConfirm();
    await flush();

    expect(c.counts()).toEqual({ reads: 1, commits: 1 });
    expect(c.stored().records.map((record) => [record.placeholder, record.originalText])).toEqual([
      ['[PERSON_1]', 'Jane Doe'],
    ]);
    expect(c.downloads).toHaveLength(1);
    expect(c.downloads[0].name).toBe('a.txt');
    expect(await readText(c.downloads[0].blob)).toBe('Call [PERSON_1].');
    expect(c.host.querySelector('.pgfr')).toBeNull();
    expect(c.said).toEqual([{ text: 'Saved a.txt with 1 item replaced.', tone: 'info' }]);
  });

  describe('pressing the button twice while the vault is being saved', () => {
    test('saves the vault once and downloads one file', async () => {
      const c = card();
      c.choose('a.txt', 'Call Jane Doe.');
      c.holdWrite();

      c.clickConfirm();
      await flush();
      // The button says so: it cannot be pressed again.
      expect(c.confirmButton()!.disabled).toBe(true);
      c.clickConfirm();
      c.clickConfirm();
      await flush();

      c.release();
      await flush();

      expect(c.counts()).toEqual({ reads: 1, commits: 1 });
      expect(c.downloads).toHaveLength(1);
      expect(c.said).toHaveLength(1);
    });

    test('holds even if the confirmation arrives without the button', async () => {
      const c = card();
      const prepared = c.choose('a.txt', 'Call Jane Doe.');
      const spans = findManualSpans(prepared.segments, 'Jane Doe', 'PERSON', []);
      c.holdRead();

      const first = c.saver.confirm(prepared, spans, DEFAULT_SETTINGS);
      const second = c.saver.confirm(prepared, spans, DEFAULT_SETTINGS);
      await flush();
      c.release();
      await Promise.all([first, second]);

      expect(c.counts()).toEqual({ reads: 1, commits: 1 });
      expect(c.downloads).toHaveLength(1);
    });
  });

  describe('closing the review while its save is under way', () => {
    test('during the vault read: nothing is written, nothing is downloaded, nothing is said', async () => {
      const c = card();
      c.choose('a.txt', 'Call Jane Doe.');
      c.holdRead();
      c.clickConfirm();
      await flush();

      c.clickClose();
      c.release();
      await flush();

      expect(c.counts().commits).toBe(0);
      expect(c.stored().records).toEqual([]);
      expect(c.downloads).toEqual([]);
      expect(c.said).toEqual([]);
    });

    test('during the vault write: the file is not downloaded and nothing is said', async () => {
      const c = card();
      c.choose('a.txt', 'Call Jane Doe.');
      c.holdWrite();
      c.clickConfirm();
      await flush();

      c.clickClose();
      c.release();
      await flush();

      expect(c.downloads).toEqual([]);
      expect(c.said).toEqual([]);
      expect(c.host.querySelector('.pgfr')).toBeNull();
    });
  });

  describe('choosing another file while the first is being saved', () => {
    test.each([
      ['during the vault read', 'holdRead' as const],
      ['during the vault write', 'holdWrite' as const],
    ])('%s: the first file is not downloaded and the second file’s review stays open', async (_when, hold) => {
      const c = card();
      c.choose('first.txt', 'Call Jane Doe.');
      c[hold]();
      c.clickConfirm();
      await flush();

      c.choose('second.txt', 'Mail John Roe.', 'John Roe');
      expect(c.reviewedFile()).toBe('second.txt');
      c.release();
      await flush();

      // The save that outlived its review did nothing more.
      expect(c.downloads).toEqual([]);
      expect(c.said).toEqual([]);
      // The second review is there, untouched and usable.
      expect(c.host.querySelector('.pgfr')).not.toBeNull();
      expect(c.reviewedFile()).toBe('second.txt');
      expect(c.confirmButton()!.disabled).toBe(false);

      c.clickConfirm();
      await flush();

      expect(c.downloads.map((download) => download.name)).toEqual(['second.txt']);
      expect(await readText(c.downloads[0].blob)).not.toContain('John Roe');
      expect(c.said).toEqual([{ text: 'Saved second.txt with 1 item replaced.', tone: 'info' }]);
      expect(c.host.querySelector('.pgfr')).toBeNull();
    });

    test('the second file can be saved while the first save is still pending', async () => {
      const c = card();
      c.choose('first.txt', 'Call Jane Doe.');
      c.holdWrite();
      c.clickConfirm();
      await flush();

      c.choose('second.txt', 'Mail John Roe.', 'John Roe');
      c.clickConfirm();
      await flush();
      c.release();
      await flush();

      expect(c.downloads.map((download) => download.name)).toEqual(['second.txt']);
    });
  });

  test('removing the card while a save is under way: nothing further happens', async () => {
    const c = card();
    c.choose('a.txt', 'Call Jane Doe.');
    c.holdWrite();
    c.clickConfirm();
    await flush();

    c.saver.destroy();
    c.release();
    await flush();

    expect(c.downloads).toEqual([]);
    expect(c.said).toEqual([]);
  });

  describe('a save that fails', () => {
    test('says so, downloads nothing, and leaves the same review ready for another try', async () => {
      const c = card();
      c.choose('a.txt', 'Call Jane Doe.');
      const gate = c.holdWrite();
      c.clickConfirm();
      await flush();
      expect(c.confirmButton()!.disabled).toBe(true);

      gate.reject(new Error('quota exceeded'));
      await flush();

      expect(c.downloads).toEqual([]);
      expect(c.said).toEqual([
        { text: 'The identity vault could not be saved, so no file was written: quota exceeded', tone: 'error' },
      ]);
      expect(c.host.querySelector('.pgfr')).not.toBeNull();
      expect(c.confirmButton()!.disabled).toBe(false);

      c.release();
      c.clickConfirm();
      await flush();

      expect(c.downloads).toHaveLength(1);
    });

    test('after the review was closed, it is not reported over whatever is on the page now', async () => {
      const c = card();
      c.choose('a.txt', 'Call Jane Doe.');
      const gate = c.holdWrite();
      c.clickConfirm();
      await flush();

      c.choose('second.txt', 'Mail John Roe.', 'John Roe');
      gate.reject(new Error('quota exceeded'));
      await flush();

      expect(c.said).toEqual([]);
      expect(c.reviewedFile()).toBe('second.txt');
      expect(c.confirmButton()!.disabled).toBe(false);
    });
  });

  test('another tab saves an identity between the read and the write: the file is rebuilt on it before it is downloaded', async () => {
    const c = card();
    const theirs = emptyVaultData();
    upsertEntity(theirs, { start: 0, end: 9, entity_type: 'PERSON', score: 0.9, text: 'Other Tab', source: 'ner' });
    c.anotherTabStores(theirs);
    c.choose('a.txt', 'Call Jane Doe.');

    c.clickConfirm();
    await flush();

    expect(c.stored().records.map((record) => [record.placeholder, record.originalText])).toEqual([
      ['[PERSON_1]', 'Other Tab'],
      ['[PERSON_2]', 'Jane Doe'],
    ]);
    // The placeholder in the file is the one that was saved, not the one the
    // first attempt handed out and the other tab already owned.
    expect(c.downloads).toHaveLength(1);
    expect(await readText(c.downloads[0].blob)).toBe('Call [PERSON_2].');
  });

  test('with cross-session memory off the vault is not touched and the file is saved at once', async () => {
    const c = card({ vaultOn: false });
    c.choose('a.txt', 'Call Jane Doe.');

    c.clickConfirm();
    await flush();

    expect(c.counts()).toEqual({ reads: 0, commits: 0 });
    expect(c.downloads).toHaveLength(1);
    expect(await readText(c.downloads[0].blob)).toBe('Call [PERSON_1].');
  });
});

describe('the review’s confirm button', () => {
  function mounted(newIdentities = 0) {
    const prepared = prepare('a.txt', 'Call Jane Doe.');
    const host = document.createElement('div');
    document.body.append(host);
    const onConfirm = jest.fn();
    let ok = true;
    const handle = mountFileReview(
      host,
      {
        fileName: 'a.txt',
        format: 'txt',
        fallbackPlainText: false,
        nerParticipated: true,
        segments: prepared.segments,
        spans: findManualSpans(prepared.segments, 'Jane Doe', 'PERSON', []).map((span) => ({
          ...span,
          source: 'ner' as const,
          score: 0.9,
          selectedByDefault: true,
        })),
        replacementMode: 'placeholder',
        vaultEnabled: true,
      },
      {
        preview: () => ({ ok, filename: 'a.txt', newIdentities, typeChanges: 0, formulaGuarded: 0 }),
        onConfirm,
        onUploadOriginal: jest.fn(),
        onCancel: jest.fn(),
      },
    );
    const confirm = host.querySelector('#pg-file-confirm-btn') as HTMLButtonElement;
    const firstRow = (): HTMLInputElement => host.querySelector('.pgfr-row input[type="checkbox"]') as HTMLInputElement;
    return { handle, confirm, onConfirm, host, firstRow, setOk: (next: boolean) => (ok = next) };
  }

  test('is disabled while busy and comes back afterwards', () => {
    const { handle, confirm, onConfirm } = mounted();
    expect(confirm.disabled).toBe(false);

    handle.setBusy(true);
    expect(confirm.disabled).toBe(true);
    confirm.click();
    confirm.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onConfirm).not.toHaveBeenCalled();

    handle.setBusy(false);
    expect(confirm.disabled).toBe(false);
    confirm.click();
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  test('changing the selection while busy does not bring it back early', () => {
    const { handle, confirm, firstRow } = mounted();
    handle.setBusy(true);

    const box = firstRow();
    box.checked = false;
    box.dispatchEvent(new Event('change', { bubbles: true }));

    expect(confirm.disabled).toBe(true);
  });

  test('no longer busy is not the same as allowed: a selection that cannot be applied still blocks it', () => {
    const { handle, confirm, firstRow, setOk } = mounted();
    handle.setBusy(true);
    setOk(false);
    const box = firstRow();
    box.dispatchEvent(new Event('change', { bubbles: true }));

    handle.setBusy(false);

    expect(confirm.disabled).toBe(true);
  });

  test('nor is the acknowledgement for a large number of new identities skipped', () => {
    const { handle, confirm, host } = mounted(500);
    expect(confirm.disabled).toBe(true);

    handle.setBusy(true);
    handle.setBusy(false);
    expect(confirm.disabled).toBe(true);

    const ack = host.querySelector('#pg-file-ack') as HTMLInputElement;
    ack.checked = true;
    ack.dispatchEvent(new Event('change', { bubbles: true }));
    expect(confirm.disabled).toBe(false);

    handle.setBusy(true);
    expect(confirm.disabled).toBe(true);
  });
});
