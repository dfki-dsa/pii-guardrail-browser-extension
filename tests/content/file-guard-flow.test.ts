/** @jest-environment jsdom */

import '../helpers/jsdom-globals';
import { FileGuardFlow, type FileGuardFlowDeps } from '../../src/content/file-guard-flow';
import { FileUploadInterceptor, type HeldUpload, type ReinjectOutcome } from '../../src/content/file-upload-interceptor';
import { createModalTurnQueue } from '../../src/content/modal-turn';
import { DEFAULT_SETTINGS } from '../../src/shared/constants';
import { EntityMap } from '../../src/shared/entity-map';
import { classifyUploadFile, type DetectPiiFn, type WindowDetection } from '../../src/shared/file-formats';
import { prepareFileFromBytes, prepareOfficeFromBytes } from '../../src/shared/file-review/file-pipeline';
import { emptyVaultData, upsertEntity, type IdentityVaultData } from '../../src/shared/identity-vault';
import type { PiiSpan, Settings } from '../../src/shared/message-types';
import { packageBytes, wordDocument } from '../shared/file-formats/office-fixtures';

const SENTINEL = 'Jane Doe';
const contents = new WeakMap<File, Uint8Array>();

function makeFile(name: string, data: string | Uint8Array, type = 'text/plain'): File {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const file = new File([bytes as BlobPart], name, { type });
  contents.set(file, bytes);
  return file;
}

function readText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

function shadowOf(hostId: string): ShadowRoot | null {
  return document.getElementById(hostId)?.shadowRoot ?? null;
}

async function click(hostId: string, buttonId: string): Promise<void> {
  await until(() => shadowOf(hostId)?.querySelector(`#${buttonId}`) != null, `#${buttonId} in #${hostId}`);
  (shadowOf(hostId)!.querySelector(`#${buttonId}`) as HTMLButtonElement).click();
}

const REVIEW = 'pg-file-review-host';
const DIALOG = 'pg-file-guard-dialog-host';
const NOTICE = 'pg-file-guard-notice-host';

function noticeText(): string {
  return shadowOf(NOTICE)?.textContent ?? '';
}

interface Harness {
  flow: FileGuardFlow;
  settings: Settings;
  vault: IdentityVaultData;
  entityMap: EntityMap;
  reinject: jest.Mock<ReinjectOutcome, [HeldUpload, readonly File[]]>;
  confirmAttached: jest.Mock<Promise<boolean>, [readonly string[]]>;
  endPageDrag: jest.Mock;
  /** What storage holds. Defaults to the tab's own copy: no other tab wrote. */
  loadFreshVault: jest.Mock<Promise<IdentityVaultData>, []>;
  commitVault: jest.Mock<
    ReturnType<FileGuardFlowDeps['commitVault']>,
    Parameters<FileGuardFlowDeps['commitVault']>
  >;
  commitEntityMap: jest.Mock<void, [EntityMap]>;
  recordTokens: jest.Mock<void, [readonly string[]]>;
  updateSettings: jest.Mock<Promise<void>, [Partial<Settings>]>;
  detect: jest.Mock<Promise<WindowDetection>, [string, AbortSignal?]>;
  hold: (files: File[], entry?: HeldUpload['entry']) => Promise<void>;
}

function harness(settingsPatch: Partial<Settings> = {}, depsPatch: Partial<FileGuardFlowDeps> = {}): Harness {
  const h = {} as Harness;
  h.settings = { ...DEFAULT_SETTINGS, fileUploadGuardEnabled: true, ...settingsPatch };
  h.vault = emptyVaultData();
  h.entityMap = new EntityMap();
  const input = document.createElement('input');
  h.reinject = jest.fn<ReinjectOutcome, [HeldUpload, readonly File[]]>(() => ({ status: 'dispatched', input }));
  h.confirmAttached = jest.fn<Promise<boolean>, [readonly string[]]>(() => Promise.resolve(true));
  h.endPageDrag = jest.fn();
  h.loadFreshVault = jest.fn(async () => JSON.parse(JSON.stringify(h.vault)) as IdentityVaultData);
  h.commitVault = jest.fn<
    ReturnType<FileGuardFlowDeps['commitVault']>,
    Parameters<FileGuardFlowDeps['commitVault']>
  >(async (vault: IdentityVaultData) => {
    h.vault = vault;
  });
  h.commitEntityMap = jest.fn((map: EntityMap) => {
    h.entityMap = map;
  });
  h.recordTokens = jest.fn();
  h.updateSettings = jest.fn(async (patch: Partial<Settings>) => {
    h.settings = { ...h.settings, ...patch };
  });
  h.detect = jest.fn<Promise<WindowDetection>, [string, AbortSignal?]>(async (text) => {
    const spans: PiiSpan[] = [];
    for (const match of text.matchAll(/Jane Doe|John Roe/g)) {
      const start = match.index ?? 0;
      spans.push({ start, end: start + match[0].length, entity_type: 'PERSON', score: 0.9, text: match[0], source: 'ner' });
    }
    return { spans, nerParticipated: true };
  });

  const deps: FileGuardFlowDeps = {
    interceptor: {
      reinject: h.reinject,
      confirmAttached: h.confirmAttached,
      endPageDrag: h.endPageDrag,
    },
    getSettings: () => h.settings,
    updateSettings: h.updateSettings,
    getVault: () => h.vault,
    loadFreshVault: h.loadFreshVault,
    commitVault: h.commitVault,
    getEntityMap: () => h.entityMap,
    commitEntityMap: h.commitEntityMap,
    recordTokens: h.recordTokens,
    getAdaptiveThresholds: () => ({}),
    addToAllowlist: jest.fn(),
    addToBlocklist: jest.fn(),
    prepare: async (file) => {
      const bytes = contents.get(file) ?? new Uint8Array(0);
      const classified = classifyUploadFile(file);
      return classified.kind === 'office'
        ? prepareOfficeFromBytes(file, classified.officeFormat, bytes)
        : prepareFileFromBytes(file, bytes);
    },
    detect: h.detect as unknown as DetectPiiFn,
    ...depsPatch,
  };
  h.flow = new FileGuardFlow(deps);
  h.hold = (files, entry = 'input') => h.flow.handle(heldUpload(files, entry));
  return h;
}

function heldUpload(files: File[], entry: HeldUpload['entry'] = 'input', containsDirectory = false): HeldUpload {
  return {
    files,
    entry,
    sourceInput: null,
    eventTarget: document.body,
    containsDirectory,
    originUrl: window.location.origin + window.location.pathname + window.location.search,
    originComposer: null,
    targetInputAtHold: null,
  };
}

function emailSpans(text: string): PiiSpan[] {
  const spans: PiiSpan[] = [];
  for (const match of text.matchAll(/[\w.]+@[\w.]+\.com/g)) {
    const start = match.index ?? 0;
    spans.push({ start, end: start + match[0].length, entity_type: 'EMAIL', score: 0.95, text: match[0], source: 'regex' });
  }
  return spans;
}

function stubDownloads(): jest.Mock {
  const createObjectURL = jest.fn(() => 'blob:pg-test');
  Object.assign(URL, { createObjectURL, revokeObjectURL: jest.fn() });
  jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  return createObjectURL;
}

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

describe('FileGuardFlow', () => {
  test('a file with personal data is reviewed, rebuilt and handed back exactly once', async () => {
    const h = harness();
    const original = makeFile('contacts.csv', `id,name\n1,${SENTINEL}\n2,${SENTINEL}\n`, 'text/csv');

    const done = h.hold([original]);
    await click(REVIEW, 'pg-file-confirm-btn');
    await done;

    expect(h.reinject).toHaveBeenCalledTimes(1);
    const [, files] = h.reinject.mock.calls[0];
    expect(files).toHaveLength(1);
    expect(files[0]).not.toBe(original);
    expect(files[0].name).toBe('contacts.csv');
    expect(files[0].type).toBe('text/csv');
    const text = await readText(files[0]);
    expect(text).toBe('id,name\n1,[PERSON_1]\n2,[PERSON_1]\n');
    expect(text).not.toContain(SENTINEL);

    expect(h.commitVault).toHaveBeenCalledTimes(1);
    expect(h.vault.records.map((record) => [record.placeholder, record.originalText])).toEqual([
      ['[PERSON_1]', SENTINEL],
    ]);
    expect(h.recordTokens).toHaveBeenCalledWith(['[PERSON_1]']);
    expect(h.confirmAttached).toHaveBeenCalledWith(['contacts.csv']);
    expect(noticeText()).toContain('2 item(s) replaced in contacts.csv');
  });

  test('the vault is saved before the file is handed to the page', async () => {
    const h = harness();
    const order: string[] = [];
    h.commitVault.mockImplementation(async () => {
      order.push('vault');
    });
    h.reinject.mockImplementation(() => {
      order.push('reinject');
      return { status: 'failed', reason: 'no-input' };
    });

    const done = h.hold([makeFile('a.txt', `Call ${SENTINEL}.`)]);
    await click(REVIEW, 'pg-file-confirm-btn');
    await click(DIALOG, 'pg-file-dialog-cancel');
    await done;

    expect(order).toEqual(['vault', 'reinject']);
  });

  test('a clean file goes back as the original, and says so', async () => {
    const h = harness();
    const original = makeFile('notes.txt', 'Nothing personal in here.');

    await h.hold([original]);

    expect(document.getElementById(REVIEW)).toBeNull();
    expect(h.reinject.mock.calls[0][1]).toEqual([original]);
    expect(h.reinject.mock.calls[0][1][0]).toBe(original);
    expect(h.commitVault).not.toHaveBeenCalled();
    expect(h.recordTokens).not.toHaveBeenCalled();
    expect(noticeText()).toContain('No personal data found in notes.txt');
  });

  test('a file handed back by paste is reported like one handed back through an input', async () => {
    const h = harness();
    const composer = document.createElement('div');
    h.reinject.mockReturnValue({ status: 'pasted', composer });
    h.confirmAttached.mockResolvedValue(true);

    const done = h.hold([makeFile('a.txt', `Call ${SENTINEL}.`)], 'drop');
    await click(REVIEW, 'pg-file-confirm-btn');
    await done;

    expect(h.reinject).toHaveBeenCalledTimes(1);
    expect(h.recordTokens).toHaveBeenCalled();
    expect(noticeText()).toContain('replaced in a.txt');
    expect(noticeText()).not.toContain('could not be attached');
  });

  test('a held drop tells the page at once that the drag is over, and only once', async () => {
    const h = harness();

    const done = h.hold([makeFile('a.txt', `Call ${SENTINEL}.`)], 'drop');
    // Before the scan or the review: the page's drop zone must not cover them.
    expect(h.endPageDrag).toHaveBeenCalledTimes(1);
    expect(h.endPageDrag).toHaveBeenCalledWith(document.body);

    await click(REVIEW, 'pg-file-cancel-btn');
    await done;

    expect(h.endPageDrag).toHaveBeenCalledTimes(1);
  });

  test('a file chosen in the picker sends no drag events', async () => {
    const h = harness();

    const done = h.hold([makeFile('a.txt', `Call ${SENTINEL}.`)]);
    await click(REVIEW, 'pg-file-cancel-btn');
    await done;

    expect(h.endPageDrag).not.toHaveBeenCalled();
  });

  test('cancel uploads nothing, always, and saves nothing', async () => {
    // Even with a remembered "paste original" for cancelled paste scans.
    const h = harness({ cancelDetectionBehavior: 'paste-original' });

    const done = h.hold([makeFile('a.txt', `Call ${SENTINEL}.`)], 'drop');
    await click(REVIEW, 'pg-file-cancel-btn');
    await done;

    expect(h.reinject).not.toHaveBeenCalled();
    expect(h.commitVault).not.toHaveBeenCalled();
    expect(h.vault.records).toEqual([]);
    expect(h.endPageDrag).toHaveBeenCalledWith(document.body);
    expect(noticeText()).toContain('a.txt was not uploaded.');
  });

  test('"Upload original" hands back the untouched file by the user’s explicit choice', async () => {
    const h = harness();
    const original = makeFile('a.txt', `Call ${SENTINEL}.`);

    const done = h.hold([original]);
    await click(REVIEW, 'pg-file-original-btn');
    await done;

    expect(h.reinject.mock.calls[0][1][0]).toBe(original);
    expect(h.commitVault).not.toHaveBeenCalled();
    expect(noticeText()).toContain('a.txt uploaded as it is, not sanitized');
  });

  describe('a scan that failed is not a clean scan', () => {
    test('nothing is uploaded when the user cancels', async () => {
      const h = harness();
      h.detect.mockResolvedValue({ spans: [], error: 'wasm exploded' });

      const done = h.hold([makeFile('a.txt', `Call ${SENTINEL}.`)]);
      await click(DIALOG, 'pg-file-dialog-cancel');
      await done;

      expect(h.reinject).not.toHaveBeenCalled();
      expect(noticeText()).not.toContain('No personal data');
    });

    test('retry scans again and carries on from there', async () => {
      const h = harness();
      h.detect.mockResolvedValueOnce({ spans: [], error: 'offscreen document closed' });

      const done = h.hold([makeFile('a.txt', `Call ${SENTINEL}.`)]);
      await click(DIALOG, 'pg-file-dialog-retry');
      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      expect(h.detect).toHaveBeenCalledTimes(2);
      expect(await readText(h.reinject.mock.calls[0][1][0])).toBe('Call [PERSON_1].');
    });

    test('"Upload original" after a failed scan is the user’s call', async () => {
      const h = harness();
      h.detect.mockRejectedValue(new Error('pipeline crashed'));
      const original = makeFile('a.txt', `Call ${SENTINEL}.`);

      const done = h.hold([original]);
      await click(DIALOG, 'pg-file-dialog-upload-original');
      await done;

      expect(h.reinject.mock.calls[0][1][0]).toBe(original);
    });

    test('an extension reload uploads nothing and asks for a refresh', async () => {
      const h = harness();
      h.detect.mockRejectedValue(new Error('Extension context invalidated.'));

      const done = h.hold([makeFile('a.txt', `Call ${SENTINEL}.`)]);
      await until(() => (shadowOf(DIALOG)?.textContent ?? '').includes('Refresh this page'), 'the reload dialog');
      await click(DIALOG, 'pg-file-dialog-cancel');
      await done;

      expect(h.reinject).not.toHaveBeenCalled();
    });
  });

  describe('files that cannot be reviewed', () => {
    const legacyDoc = (): File => makeFile('report.doc', 'legacy-doc', 'application/msword');
    const png = (): File => makeFile('shot.png', 'x', 'image/png');

    test('"ask" holds the file until the user chooses, and can remember the choice for documents', async () => {
      const h = harness();
      const file = legacyDoc();

      const done = h.hold([file]);
      await until(() => shadowOf(DIALOG) !== null, 'the unsupported-file dialog');
      expect(h.reinject).not.toHaveBeenCalled();
      (shadowOf(DIALOG)!.querySelector('.remember') as HTMLInputElement).checked = true;
      await click(DIALOG, 'pg-file-dialog-upload-unreviewed');
      await done;

      expect(h.reinject.mock.calls[0][1][0]).toBe(file);
      expect(h.updateSettings).toHaveBeenCalledWith({ unsupportedFileBehavior: 'upload-unreviewed' });
      expect(h.detect).not.toHaveBeenCalled();
      // The notice says it was not sanitized; it never says it is clean.
      expect(noticeText()).toContain('report.doc uploaded as it is, not sanitized');
      expect(noticeText()).not.toContain('No personal data');
    });

    test('cancelling uploads nothing; remembering that blocks the next one without asking', async () => {
      const h = harness();

      const first = h.hold([legacyDoc()]);
      await until(() => shadowOf(DIALOG) !== null, 'the unsupported-file dialog');
      (shadowOf(DIALOG)!.querySelector('.remember') as HTMLInputElement).checked = true;
      await click(DIALOG, 'pg-file-dialog-cancel');
      await first;

      expect(h.reinject).not.toHaveBeenCalled();
      expect(h.settings.unsupportedFileBehavior).toBe('block');

      await h.hold([legacyDoc()]);
      expect(document.getElementById(DIALOG)).toBeNull();
      expect(h.reinject).not.toHaveBeenCalled();
    });

    test('images follow their own remembered choice, apart from documents', async () => {
      const h = harness({ unsupportedFileBehavior: 'block', unsupportedImageBehavior: 'upload-unreviewed' });
      const image = png();

      await h.hold([image, legacyDoc()]);

      expect(document.getElementById(DIALOG)).toBeNull();
      expect(h.reinject.mock.calls[0][1]).toEqual([image]);
      expect(noticeText()).toContain('report.doc not uploaded');
    });

    test('remembering a choice for images does not touch the choice for documents', async () => {
      const h = harness();

      const done = h.hold([png()]);
      await until(() => shadowOf(DIALOG) !== null, 'the unsupported-image dialog');
      expect(shadowOf(DIALOG)!.querySelector('label')?.textContent).toBe('Remember my choice for images');
      (shadowOf(DIALOG)!.querySelector('.remember') as HTMLInputElement).checked = true;
      await click(DIALOG, 'pg-file-dialog-upload-unreviewed');
      await done;

      expect(h.updateSettings).toHaveBeenCalledWith({ unsupportedImageBehavior: 'upload-unreviewed' });
      expect(h.settings.unsupportedFileBehavior).toBe('ask');
    });

    test('files past the tenth in one action are not reviewed', async () => {
      const h = harness({ unsupportedFileBehavior: 'block' });
      const files = Array.from({ length: 11 }, (_, i) => makeFile(`clean-${i}.txt`, 'nothing here'));

      await h.hold(files);

      expect(h.reinject.mock.calls[0][1]).toHaveLength(10);
      expect(noticeText()).toContain('clean-10.txt not uploaded');
    });
  });

  describe('handing the file back', () => {
    test('no usable input: nothing is uploaded and the sanitized copy is offered once', async () => {
      const h = harness();
      h.reinject.mockReturnValue({ status: 'failed', reason: 'ambiguous' });
      const createObjectURL = jest.fn(() => 'blob:pg-test');
      Object.assign(URL, { createObjectURL, revokeObjectURL: jest.fn() });
      jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

      const done = h.hold([makeFile('a.txt', `Call ${SENTINEL}.`)], 'drop');
      await click(REVIEW, 'pg-file-confirm-btn');
      await click(DIALOG, 'pg-file-dialog-save-copy');
      await done;

      // One route, one attempt. There is no second.
      expect(h.reinject).toHaveBeenCalledTimes(1);
      expect(h.confirmAttached).not.toHaveBeenCalled();
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(h.endPageDrag).toHaveBeenCalledTimes(1);
    });

    test('unconfirmed: a notice with "Save sanitized copy", and no second attempt', async () => {
      const h = harness();
      h.confirmAttached.mockResolvedValue(false);

      const done = h.hold([makeFile('a.txt', `Call ${SENTINEL}.`)]);
      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      expect(h.reinject).toHaveBeenCalledTimes(1);
      expect(noticeText()).toContain('Couldn’t confirm that a.txt was attached.');
      expect(shadowOf(NOTICE)?.querySelector('#pg-file-notice-action-btn')?.textContent).toBe('Save sanitized copy');
      // The tokens are on the page whether or not it could be confirmed.
      expect(h.recordTokens).toHaveBeenCalledWith(['[PERSON_1]']);
    });
  });

  describe('several files in one action', () => {
    test('are reviewed in turn and handed back together; a declined one is left out', async () => {
      const h = harness();
      const first = makeFile('first.txt', `Call ${SENTINEL}.`);
      const second = makeFile('second.txt', `Also ${SENTINEL} and John Roe.`);
      const clean = makeFile('clean.txt', 'nothing here');

      const done = h.hold([first, clean, second]);
      await until(() => (shadowOf(REVIEW)?.textContent ?? '').includes('File 1 of 3'), 'the first review');
      await click(REVIEW, 'pg-file-cancel-btn');
      await until(() => (shadowOf(REVIEW)?.textContent ?? '').includes('File 3 of 3'), 'the last review');
      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      expect(h.reinject).toHaveBeenCalledTimes(1);
      const files = h.reinject.mock.calls[0][1];
      expect(files.map((file) => file.name)).toEqual(['clean.txt', 'second.txt']);
      expect(files[0]).toBe(clean);
      expect(await readText(files[1])).toBe('Also [PERSON_1] and [PERSON_2].');
      expect(h.commitVault).toHaveBeenCalledTimes(1);
    });

    test('one identity gets one token across the files of an action', async () => {
      const h = harness();

      const done = h.hold([makeFile('a.txt', `Call ${SENTINEL}.`), makeFile('b.txt', `Mail ${SENTINEL}.`)]);
      await until(() => (shadowOf(REVIEW)?.textContent ?? '').includes('File 1 of 2'), 'the first review');
      await click(REVIEW, 'pg-file-confirm-btn');
      await until(() => (shadowOf(REVIEW)?.textContent ?? '').includes('File 2 of 2'), 'the second review');
      // The second file's review already knows the identity from the first.
      expect(shadowOf(REVIEW)!.querySelector('.pgfr-facts')!.textContent).toContain('New identities0');
      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      const files = h.reinject.mock.calls[0][1];
      expect(await readText(files[0])).toBe('Call [PERSON_1].');
      expect(await readText(files[1])).toBe('Mail [PERSON_1].');
      expect(h.vault.records).toHaveLength(1);
      expect(h.commitVault).toHaveBeenCalledTimes(1);
    });
  });

  describe('identities another tab saved while the review was open', () => {
    const OTHER = 'other.tab@example.com';
    const MINE = 'reviewed.file@example.com';

    /** The vault in storage after another tab replaced `OTHER`: `[EMAIL_1]`, counter at 1. */
    function vaultAfterOtherTab(): IdentityVaultData {
      const vault = emptyVaultData();
      upsertEntity(vault, { start: 0, end: OTHER.length, entity_type: 'EMAIL', score: 0.95, text: OTHER, source: 'regex' });
      return vault;
    }

    function emailHarness(): Harness {
      const h = harness();
      h.detect.mockImplementation(async (text) => ({ spans: emailSpans(text), nerParticipated: true }));
      return h;
    }

    test('a paste confirmed while the vault is being saved keeps its mappings', async () => {
      const h = emailHarness();
      h.commitVault.mockImplementationOnce(async (vault: IdentityVaultData) => {
        // The paste lands in the conversation map while this save is in flight.
        h.entityMap.addExternal('[PERSON_4]', 'Jane');
        h.vault = vault;
      });

      const done = h.hold([makeFile('a.txt', `Write to ${MINE}.`)]);
      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      expect(h.entityMap.getOriginal('[PERSON_4]')).toBe('Jane');
      expect(h.entityMap.getOriginal('[EMAIL_1]')).toBe(MINE);
    });

    test('a conversation map swapped in during the save is added to, not replaced', async () => {
      const h = emailHarness();
      const loaded = new EntityMap({ '[PERSON_1]': 'Ada' });
      h.commitVault.mockImplementationOnce(async (vault: IdentityVaultData) => {
        h.entityMap = loaded;
        h.vault = vault;
      });

      const done = h.hold([makeFile('a.txt', `Write to ${MINE}.`)]);
      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      expect(h.entityMap).toBe(loaded);
      expect(loaded.toStored()).toEqual({ '[PERSON_1]': 'Ada', '[EMAIL_1]': MINE });
    });

    test('are kept, and the reviewed file’s identity is numbered after them', async () => {
      const h = emailHarness();
      const done = h.hold([makeFile('a.txt', `Write to ${MINE}.`)]);
      await until(() => shadowOf(REVIEW) !== null, 'the review');

      // The review is open on a vault with nothing in it. Another tab saves.
      expect(h.vault.records).toEqual([]);
      const stored = vaultAfterOtherTab();
      expect(stored.counters.EMAIL).toBe(1);
      h.loadFreshVault.mockResolvedValue(stored);

      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      expect(h.loadFreshVault).toHaveBeenCalledTimes(1);
      expect(h.commitVault).toHaveBeenCalledTimes(1);
      const committed = h.commitVault.mock.calls[0][0];
      expect(committed.records.map((record) => [record.placeholder, record.originalText])).toEqual([
        ['[EMAIL_1]', OTHER],
        ['[EMAIL_2]', MINE],
      ]);
      expect(committed.counters.EMAIL).toBe(2);
      expect(await readText(h.reinject.mock.calls[0][1][0])).toBe('Write to [EMAIL_2].');
      expect(h.recordTokens).toHaveBeenCalledWith(['[EMAIL_2]']);
    });

    test('the same person saved by the other tab keeps the placeholder that tab gave them', async () => {
      const h = emailHarness();
      const done = h.hold([makeFile('a.txt', `Write to ${OTHER} and ${MINE}.`)]);
      await until(() => shadowOf(REVIEW) !== null, 'the review');
      h.loadFreshVault.mockResolvedValue(vaultAfterOtherTab());

      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      expect(await readText(h.reinject.mock.calls[0][1][0])).toBe('Write to [EMAIL_1] and [EMAIL_2].');
      expect(h.commitVault.mock.calls[0][0].records).toHaveLength(2);
    });

    test('the vault is read after the last review closes, not before the first', async () => {
      const h = emailHarness();
      const done = h.hold([makeFile('a.txt', `Write to ${MINE}.`), makeFile('b.txt', `Copy ${MINE}.`)]);

      await until(() => (shadowOf(REVIEW)?.textContent ?? '').includes('File 1 of 2'), 'the first review');
      await click(REVIEW, 'pg-file-confirm-btn');
      await until(() => (shadowOf(REVIEW)?.textContent ?? '').includes('File 2 of 2'), 'the second review');
      expect(h.loadFreshVault).not.toHaveBeenCalled();
      expect(h.commitVault).not.toHaveBeenCalled();
      h.loadFreshVault.mockResolvedValue(vaultAfterOtherTab());
      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      const files = h.reinject.mock.calls[0][1];
      expect(await readText(files[0])).toBe('Write to [EMAIL_2].');
      expect(await readText(files[1])).toBe('Copy [EMAIL_2].');
      expect(h.commitVault).toHaveBeenCalledTimes(1);
    });

    describe('a save that is refused because storage changed after the vault was read', () => {
      test('rebuilds the file on what storage holds, saves again, and uploads that file', async () => {
        const h = emailHarness();
        // Read: empty. Then another tab saves `[EMAIL_1]` before this one does.
        const stored = vaultAfterOtherTab();
        h.commitVault.mockImplementationOnce(async () => ({ committed: false, currentVault: stored }));

        const done = h.hold([makeFile('a.txt', `Write to ${MINE}.`)]);
        await click(REVIEW, 'pg-file-confirm-btn');
        await done;

        expect(h.loadFreshVault).toHaveBeenCalledTimes(1);
        expect(h.commitVault).toHaveBeenCalledTimes(2);

        // The refused attempt had given the other tab's placeholder to this file.
        const [refused, refusedBase] = h.commitVault.mock.calls[0];
        expect(refused.records.map((record) => [record.placeholder, record.originalText])).toEqual([
          ['[EMAIL_1]', MINE],
        ]);
        expect(refusedBase?.records).toEqual([]);

        // The second is built on what storage held, and says so.
        const [saved, savedBase] = h.commitVault.mock.calls[1];
        expect(savedBase).toBe(stored);
        expect(saved.records.map((record) => [record.placeholder, record.originalText])).toEqual([
          ['[EMAIL_1]', OTHER],
          ['[EMAIL_2]', MINE],
        ]);
        expect(saved.counters.EMAIL).toBe(2);
        // What storage held was worked on as a copy.
        expect(stored.records).toHaveLength(1);

        // Nothing of the refused attempt reaches the page or the conversation.
        expect(h.reinject).toHaveBeenCalledTimes(1);
        expect(await readText(h.reinject.mock.calls[0][1][0])).toBe('Write to [EMAIL_2].');
        expect(h.recordTokens).toHaveBeenCalledWith(['[EMAIL_2]']);
        expect(h.commitEntityMap).toHaveBeenCalledTimes(1);
        expect(h.entityMap.toStored()).toEqual({ '[EMAIL_2]': MINE });
        expect(noticeText()).toContain('1 item(s) replaced in a.txt');
      });

      test('every approved file of the action is rebuilt, not only the one that collided', async () => {
        const h = emailHarness();
        const stored = vaultAfterOtherTab();
        h.commitVault.mockImplementationOnce(async () => ({ committed: false, currentVault: stored }));

        const done = h.hold([
          makeFile('a.txt', `Write to ${MINE}.`),
          makeFile('b.txt', `Copy ${MINE} and second.person@example.com.`),
        ]);
        await until(() => (shadowOf(REVIEW)?.textContent ?? '').includes('File 1 of 2'), 'the first review');
        await click(REVIEW, 'pg-file-confirm-btn');
        await until(() => (shadowOf(REVIEW)?.textContent ?? '').includes('File 2 of 2'), 'the second review');
        await click(REVIEW, 'pg-file-confirm-btn');
        await done;

        const files = h.reinject.mock.calls[0][1];
        expect(files).toHaveLength(2);
        expect(await readText(files[0])).toBe('Write to [EMAIL_2].');
        expect(await readText(files[1])).toBe('Copy [EMAIL_2] and [EMAIL_3].');
        expect(noticeText()).toContain('3 item(s) replaced in 2 files');
      });

      test('a second refusal is followed too', async () => {
        const h = emailHarness();
        const first = vaultAfterOtherTab();
        const second = vaultAfterOtherTab();
        upsertEntity(second, { start: 0, end: 5, entity_type: 'EMAIL', score: 0.95, text: 'third.tab@example.com', source: 'regex' });
        h.commitVault
          .mockImplementationOnce(async () => ({ committed: false, currentVault: first }))
          .mockImplementationOnce(async () => ({ committed: false, currentVault: second }));

        const done = h.hold([makeFile('a.txt', `Write to ${MINE}.`)]);
        await click(REVIEW, 'pg-file-confirm-btn');
        await done;

        expect(h.commitVault).toHaveBeenCalledTimes(3);
        expect(h.commitVault.mock.calls[2][1]).toBe(second);
        expect(await readText(h.reinject.mock.calls[0][1][0])).toBe('Write to [EMAIL_3].');
      });

      test('storage that never holds still: nothing is uploaded and the vault is not written over', async () => {
        const h = emailHarness();
        h.commitVault.mockImplementation(async () => ({ committed: false, currentVault: vaultAfterOtherTab() }));
        jest.spyOn(console, 'error').mockImplementation(() => undefined);

        const done = h.hold([makeFile('a.txt', `Write to ${MINE}.`)], 'drop');
        await click(REVIEW, 'pg-file-confirm-btn');
        await done;

        expect(h.commitVault).toHaveBeenCalledTimes(8);
        expect(h.reinject).not.toHaveBeenCalled();
        expect(h.commitEntityMap).not.toHaveBeenCalled();
        expect(h.recordTokens).not.toHaveBeenCalled();
        expect(h.endPageDrag).toHaveBeenCalledTimes(1);
        expect(noticeText()).toContain('could not save its identity vault, so nothing was uploaded');
      });

      test('a save reported as committed is not repeated', async () => {
        const h = emailHarness();
        h.commitVault.mockImplementation(async (vault) => ({ committed: true, vault }));

        const done = h.hold([makeFile('a.txt', `Write to ${MINE}.`)]);
        await click(REVIEW, 'pg-file-confirm-btn');
        await done;

        expect(h.commitVault).toHaveBeenCalledTimes(1);
        expect(await readText(h.reinject.mock.calls[0][1][0])).toBe('Write to [EMAIL_1].');
      });
    });

    test('a vault that cannot be read uploads nothing and saves nothing', async () => {
      const h = emailHarness();
      h.loadFreshVault.mockRejectedValue(new Error('storage unavailable'));
      jest.spyOn(console, 'error').mockImplementation(() => undefined);

      const done = h.hold([makeFile('a.txt', `Write to ${MINE}.`)]);
      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      expect(h.reinject).not.toHaveBeenCalled();
      expect(h.commitVault).not.toHaveBeenCalled();
      expect(noticeText()).toContain('could not read its identity vault, so nothing was uploaded');
    });

    test('with the vault off, storage is not read', async () => {
      const h = harness({ identityVaultEnabled: false });

      const done = h.hold([makeFile('a.txt', `Call ${SENTINEL}.`)]);
      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      expect(h.loadFreshVault).not.toHaveBeenCalled();
    });
  });

  describe('a replacement this tab already uses for another value', () => {
    const THEIRS = 'other.tab@example.com';
    const OURS = 'this.tab@example.com';

    /**
     * Both tabs issued `[EMAIL_1]`. The vault kept the other tab's and moved
     * this tab's address to `[EMAIL_2]`; this tab's `[EMAIL_1]` is on its page.
     */
    function vaultAfterRenumbering(): IdentityVaultData {
      const vault = emptyVaultData();
      for (const text of [THEIRS, OURS]) {
        upsertEntity(vault, { start: 0, end: text.length, entity_type: 'EMAIL', score: 0.95, text, source: 'regex' });
      }
      return vault;
    }

    function clashHarness(depsPatch: Partial<FileGuardFlowDeps> = {}): Harness {
      const h = harness({}, depsPatch);
      h.detect.mockImplementation(async (text) => ({ spans: emailSpans(text), nerParticipated: true }));
      h.vault = vaultAfterRenumbering();
      return h;
    }

    test('the live map holds the other meaning: nothing is uploaded, recorded or remapped', async () => {
      const h = clashHarness();
      h.entityMap = new EntityMap({ '[EMAIL_1]': OURS });
      const createObjectURL = stubDownloads();

      const done = h.hold([makeFile('a.txt', `Write to ${THEIRS}.`)]);
      await click(REVIEW, 'pg-file-confirm-btn');
      await until(() => shadowOf(DIALOG) !== null, 'the clash dialog');
      const dialog = shadowOf(DIALOG)!;
      expect(dialog.textContent).toContain('a.txt was not uploaded.');
      expect(dialog.textContent).toContain('already uses a replacement from this file for a different value');
      expect(dialog.textContent).toContain('Affected: [EMAIL_1].');
      expect(dialog.textContent).not.toContain(THEIRS);
      expect(dialog.textContent).not.toContain(OURS);
      expect(dialog.querySelector('#pg-file-dialog-upload-original')).toBeNull();
      await click(DIALOG, 'pg-file-dialog-cancel');
      await done;

      expect(h.reinject).not.toHaveBeenCalled();
      expect(h.recordTokens).not.toHaveBeenCalled();
      expect(createObjectURL).not.toHaveBeenCalled();
      // The page's own text still means what it meant.
      expect(h.entityMap.toStored()).toEqual({ '[EMAIL_1]': OURS });
      expect(noticeText()).toContain('a.txt was not uploaded.');
    });

    test('the map has moved on and only the tab ledger remembers: still a clash', async () => {
      // A later paste of this tab's address moved the map to `[EMAIL_2]`.
      const h = clashHarness({ emittedOriginal: (token) => (token === '[EMAIL_1]' ? OURS : undefined) });
      h.entityMap = new EntityMap({ '[EMAIL_2]': OURS });

      const done = h.hold([makeFile('a.txt', `Write to ${THEIRS}.`)]);
      await click(REVIEW, 'pg-file-confirm-btn');
      await click(DIALOG, 'pg-file-dialog-cancel');
      await done;

      expect(h.reinject).not.toHaveBeenCalled();
      expect(h.recordTokens).not.toHaveBeenCalled();
      expect(h.entityMap.toStored()).toEqual({ '[EMAIL_2]': OURS });
    });

    test('the sanitized copy can be saved, with its identities in the vault', async () => {
      const NEW = 'new.person@example.com';
      const h = clashHarness();
      h.entityMap = new EntityMap({ '[EMAIL_1]': OURS });
      const createObjectURL = stubDownloads();

      const done = h.hold([makeFile('a.txt', `Write to ${THEIRS} and ${NEW}.`)]);
      await click(REVIEW, 'pg-file-confirm-btn');
      await click(DIALOG, 'pg-file-dialog-save-copy');
      await done;

      expect(h.reinject).not.toHaveBeenCalled();
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      const saved = (createObjectURL.mock.calls[0] as unknown as [File])[0];
      expect(await readText(saved)).toBe('Write to [EMAIL_1] and [EMAIL_3].');
      // Saved, so the copy can be restored from the vault wherever it is used.
      expect(h.commitVault).toHaveBeenCalledTimes(1);
      expect(h.vault.records.map((record) => [record.placeholder, record.originalText])).toEqual([
        ['[EMAIL_1]', THEIRS],
        ['[EMAIL_2]', OURS],
        ['[EMAIL_3]', NEW],
      ]);
      // Not this page's tokens: recording them is what would misdirect a restore.
      expect(h.recordTokens).not.toHaveBeenCalled();
      expect(h.entityMap.toStored()).toEqual({ '[EMAIL_1]': OURS });
    });

    test('only the clashing file is held back; the others in the action are uploaded', async () => {
      const h = clashHarness();
      h.entityMap = new EntityMap({ '[EMAIL_1]': OURS });

      const done = h.hold([makeFile('a.txt', `Write to ${THEIRS}.`), makeFile('b.txt', `Copy ${OURS}.`)]);
      await until(() => (shadowOf(REVIEW)?.textContent ?? '').includes('File 1 of 2'), 'the first review');
      await click(REVIEW, 'pg-file-confirm-btn');
      await until(() => (shadowOf(REVIEW)?.textContent ?? '').includes('File 2 of 2'), 'the second review');
      await click(REVIEW, 'pg-file-confirm-btn');
      await click(DIALOG, 'pg-file-dialog-cancel');
      await done;

      expect(h.reinject).toHaveBeenCalledTimes(1);
      const [, files] = h.reinject.mock.calls[0];
      expect(files.map((file) => file.name)).toEqual(['b.txt']);
      expect(await readText(files[0])).toBe('Copy [EMAIL_2].');
      expect(h.recordTokens).toHaveBeenCalledWith(['[EMAIL_2]']);
      expect(h.entityMap.getOriginal('[EMAIL_1]')).toBe(OURS);
    });

    describe('made by a paste confirmed while the vault was being saved', () => {
      const PASTED = 'pasted.meanwhile@example.com';
      const FILED = 'reviewed.file@example.com';

      function emptyVaultHarness(depsPatch: Partial<FileGuardFlowDeps> = {}): Harness {
        const h = harness({}, depsPatch);
        h.detect.mockImplementation(async (text) => ({ spans: emailSpans(text), nerParticipated: true }));
        return h;
      }

      test('the paste took the token the save gave the file: the file is held back', async () => {
        const h = emptyVaultHarness();
        h.commitVault.mockImplementationOnce(async (vault: IdentityVaultData) => {
          // The paste numbered its address from the vault this page held
          // before the save: `[EMAIL_1]`, the number the file was given too.
          h.entityMap.addExternal('[EMAIL_1]', PASTED);
          h.vault = vault;
        });
        const createObjectURL = stubDownloads();

        const done = h.hold([makeFile('a.txt', `Write to ${FILED}.`)]);
        await click(REVIEW, 'pg-file-confirm-btn');
        await until(() => shadowOf(DIALOG) !== null, 'the clash dialog');
        expect(shadowOf(DIALOG)!.textContent).toContain('Affected: [EMAIL_1].');
        await click(DIALOG, 'pg-file-dialog-save-copy');
        await done;

        expect(h.commitVault).toHaveBeenCalledTimes(1);
        expect(h.reinject).not.toHaveBeenCalled();
        expect(h.recordTokens).not.toHaveBeenCalled();
        // The pasted text keeps its meaning; the file's is not mixed into it.
        expect(h.entityMap.toStored()).toEqual({ '[EMAIL_1]': PASTED });
        expect(h.entityMap.getPlaceholder(FILED)).toBeUndefined();
        // The copy is right by the vault that was saved.
        expect(createObjectURL).toHaveBeenCalledTimes(1);
        const saved = (createObjectURL.mock.calls[0] as unknown as [File])[0];
        expect(await readText(saved)).toBe('Write to [EMAIL_1].');
        expect(h.vault.records.map((record) => [record.placeholder, record.originalText])).toEqual([
          ['[EMAIL_1]', FILED],
        ]);
      });

      test('known to the tab ledger alone: still held back', async () => {
        let pasted = false;
        const h = emptyVaultHarness({
          emittedOriginal: (token) => (pasted && token === '[EMAIL_1]' ? PASTED : undefined),
        });
        h.commitVault.mockImplementationOnce(async (vault: IdentityVaultData) => {
          pasted = true;
          h.vault = vault;
        });

        const done = h.hold([makeFile('a.txt', `Write to ${FILED}.`)]);
        await click(REVIEW, 'pg-file-confirm-btn');
        await click(DIALOG, 'pg-file-dialog-cancel');
        await done;

        expect(h.reinject).not.toHaveBeenCalled();
        expect(h.recordTokens).not.toHaveBeenCalled();
        expect(h.entityMap.toStored()).toEqual({});
      });

      test('only the file the paste clashes with is held back', async () => {
        const h = emptyVaultHarness();
        h.commitVault.mockImplementationOnce(async (vault: IdentityVaultData) => {
          h.entityMap.addExternal('[EMAIL_2]', PASTED);
          h.vault = vault;
        });

        const done = h.hold([makeFile('a.txt', 'Write to first@example.com.'), makeFile('b.txt', 'Copy second@example.com.')]);
        await until(() => (shadowOf(REVIEW)?.textContent ?? '').includes('File 1 of 2'), 'the first review');
        await click(REVIEW, 'pg-file-confirm-btn');
        await until(() => (shadowOf(REVIEW)?.textContent ?? '').includes('File 2 of 2'), 'the second review');
        await click(REVIEW, 'pg-file-confirm-btn');
        await click(DIALOG, 'pg-file-dialog-cancel');
        await done;

        expect(h.reinject).toHaveBeenCalledTimes(1);
        const [, files] = h.reinject.mock.calls[0];
        expect(files.map((file) => file.name)).toEqual(['a.txt']);
        expect(h.recordTokens).toHaveBeenCalledWith(['[EMAIL_1]']);
        expect(h.entityMap.toStored()).toEqual({
          '[EMAIL_1]': 'first@example.com',
          '[EMAIL_2]': PASTED,
        });
        expect(noticeText()).toContain('1 item(s) replaced in a.txt');
        expect(noticeText()).toContain('b.txt not uploaded');
      });

      test('a paste that took another token changes nothing', async () => {
        const h = emptyVaultHarness();
        h.commitVault.mockImplementationOnce(async (vault: IdentityVaultData) => {
          h.entityMap.addExternal('[PERSON_1]', 'Jane');
          h.vault = vault;
        });

        const done = h.hold([makeFile('a.txt', `Write to ${FILED}.`)]);
        await click(REVIEW, 'pg-file-confirm-btn');
        await done;

        expect(h.reinject).toHaveBeenCalledTimes(1);
        expect(h.recordTokens).toHaveBeenCalledWith(['[EMAIL_1]']);
        expect(h.entityMap.toStored()).toEqual({ '[PERSON_1]': 'Jane', '[EMAIL_1]': FILED });
      });
    });

    test('the same value under the same token is no clash, whatever its case', async () => {
      const h = clashHarness({ emittedOriginal: (token) => (token === '[EMAIL_1]' ? THEIRS : undefined) });
      h.entityMap = new EntityMap({ '[EMAIL_1]': THEIRS });

      const done = h.hold([makeFile('a.txt', `Write to ${THEIRS.toUpperCase().replace('.COM', '.com')}.`)]);
      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      expect(h.reinject).toHaveBeenCalledTimes(1);
      expect(await readText(h.reinject.mock.calls[0][1][0])).toBe('Write to [EMAIL_1].');
      expect(h.recordTokens).toHaveBeenCalledWith(['[EMAIL_1]']);
    });
  });

  describe('a chat that changed while the files were held', () => {
    const changed: ReinjectOutcome = { status: 'failed', reason: 'destination-changed' };

    test('a clean file is not attached anywhere, and the notice says why', async () => {
      const h = harness();
      h.reinject.mockReturnValue(changed);

      await h.hold([makeFile('notes.txt', 'Nothing personal in here.')], 'drop');

      expect(h.reinject).toHaveBeenCalledTimes(1);
      expect(h.confirmAttached).not.toHaveBeenCalled();
      expect(h.recordTokens).not.toHaveBeenCalled();
      expect(h.endPageDrag).toHaveBeenCalledTimes(1);
      expect(document.getElementById(DIALOG)).toBeNull();
      expect(noticeText()).toContain('The chat or page changed before notes.txt could be attached, so nothing was uploaded.');
      expect(noticeText()).toContain('Attach it again in the chat you meant it for.');
      // Only an original was queued: there is no sanitized copy to offer.
      expect(shadowOf(NOTICE)?.querySelector('#pg-file-notice-action-btn')).toBeNull();
      expect(noticeText()).not.toContain('No personal data found');
    });

    test('a sanitized file is not attached, and the copy is offered for saving', async () => {
      const h = harness();
      h.reinject.mockReturnValue(changed);
      const createObjectURL = stubDownloads();

      const done = h.hold([makeFile('a.txt', `Call ${SENTINEL}.`)]);
      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      // One attempt, no second route, nothing confirmed.
      expect(h.reinject).toHaveBeenCalledTimes(1);
      expect(h.confirmAttached).not.toHaveBeenCalled();
      expect(noticeText()).toContain('The chat or page changed before a.txt could be attached, so nothing was uploaded.');
      expect(shadowOf(NOTICE)?.querySelector('#pg-file-notice-action-btn')?.textContent).toBe('Save a copy');
      // Nothing reached a page, so nothing is filed until the copy is saved.
      expect(h.recordTokens).not.toHaveBeenCalled();
      expect(createObjectURL).not.toHaveBeenCalled();

      await click(NOTICE, 'pg-file-notice-action-btn');

      expect(createObjectURL).toHaveBeenCalledTimes(1);
      const saved = createObjectURL.mock.calls[0][0] as File;
      expect(await readText(saved)).toBe('Call [PERSON_1].');
      expect(h.recordTokens).toHaveBeenCalledWith(['[PERSON_1]']);
    });
  });

  describe('with the real interceptor deciding where the files go', () => {
    /** A settable `files`, which jsdom's file input does not have. */
    function fileInput(): HTMLInputElement {
      const input = document.createElement('input');
      input.type = 'file';
      let files: File[] = [];
      Object.defineProperty(input, 'files', { configurable: true, get: () => files, set: (next: File[]) => { files = next; } });
      return input;
    }

    function wired(): { h: Harness; input: HTMLInputElement; box: HTMLElement; pageSaw: jest.Mock; hold: (files: File[]) => Promise<void> } {
      const h = harness();
      const box = document.createElement('textarea');
      const input = fileInput();
      document.body.append(box, input);
      const pageSaw = jest.fn();
      input.addEventListener('change', pageSaw);

      const real = new FileUploadInterceptor({
        adapter: { getInputElement: () => document.querySelector('textarea') },
        isActive: () => true,
        onHeld: () => undefined,
        assignFiles: (target, files) => {
          (target as unknown as { files: File[] }).files = [...files];
          return true;
        },
      });
      h.reinject.mockImplementation((held, files) => real.reinject(held, files));

      const hold = (files: File[]): Promise<void> =>
        h.flow.handle({ ...heldUpload(files), sourceInput: input, eventTarget: input, originComposer: box, targetInputAtHold: input });
      return { h, input, box, pageSaw, hold };
    }

    beforeEach(() => window.history.replaceState(null, '', '/c/first'));
    afterEach(() => window.history.replaceState(null, '', '/'));

    test('a clean scan that ends in another chat (history.pushState) attaches nothing', async () => {
      const { h, input, pageSaw, hold } = wired();
      h.detect.mockImplementation(async () => {
        // The user opens another conversation while the scan is running.
        window.history.pushState(null, '', '/c/second');
        return { spans: [], nerParticipated: true };
      });

      await hold([makeFile('notes.txt', 'Nothing personal in here.')]);

      expect(h.reinject.mock.results[0].value).toEqual({ status: 'failed', reason: 'destination-changed' });
      expect(input.files).toEqual([]);
      expect(pageSaw).not.toHaveBeenCalled();
      expect(noticeText()).toContain('The chat or page changed before notes.txt could be attached');
      expect(noticeText()).not.toContain('No personal data found');
    });

    test('a sanitized file whose chat changed during the review attaches nothing and offers the copy', async () => {
      const { h, input, pageSaw, hold } = wired();

      const done = hold([makeFile('a.txt', `Call ${SENTINEL}.`)]);
      await until(() => shadowOf(REVIEW) !== null, 'the review');
      window.history.pushState(null, '', '/c/second');
      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      expect(input.files).toEqual([]);
      expect(pageSaw).not.toHaveBeenCalled();
      expect(shadowOf(NOTICE)?.querySelector('#pg-file-notice-action-btn')?.textContent).toBe('Save a copy');
    });

    test('a clean scan whose message box was replaced attaches nothing', async () => {
      const { h, input, box, pageSaw, hold } = wired();
      h.detect.mockImplementation(async () => {
        box.replaceWith(document.createElement('textarea'));
        return { spans: [], nerParticipated: true };
      });

      await hold([makeFile('notes.txt', 'Nothing personal in here.')]);

      expect(input.files).toEqual([]);
      expect(pageSaw).not.toHaveBeenCalled();
      expect(noticeText()).toContain('The chat or page changed');
    });

    test('a sanitized file whose original input left the page is not given to the input that replaced it', async () => {
      const { input, pageSaw, hold } = wired();
      const replacement = fileInput();
      const replacementSaw = jest.fn();
      replacement.addEventListener('change', replacementSaw);

      const done = hold([makeFile('a.txt', `Call ${SENTINEL}.`)]);
      await until(() => shadowOf(REVIEW) !== null, 'the review');
      input.replaceWith(replacement);
      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      expect(replacement.files).toEqual([]);
      expect(replacementSaw).not.toHaveBeenCalled();
      expect(pageSaw).not.toHaveBeenCalled();
      expect(shadowOf(NOTICE)?.querySelector('#pg-file-notice-action-btn')?.textContent).toBe('Save a copy');
    });

    test('nothing changed: the file is attached to the input it came from', async () => {
      const { input, pageSaw, hold } = wired();
      const original = makeFile('notes.txt', 'Nothing personal in here.');

      await hold([original]);

      expect(input.files).toEqual([original]);
      expect(pageSaw).toHaveBeenCalledTimes(1);
    });
  });

  describe('taking turns with other dialogs', () => {
    const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));

    test('a file review waits while another dialog holds the turn, and opens when it is given back', async () => {
      const turns = createModalTurnQueue();
      const h = harness({}, { withModalTurn: turns.run });
      // A paste review is open: the text of a clipboard that also held a file.
      const closePasteReview = turns.hold();

      const done = h.hold([makeFile('a.txt', `Call ${SENTINEL}.`)]);
      await until(() => h.detect.mock.calls.length > 0, 'the scan');
      await pause();

      // Scanned, and due — but not on top of the review that is open.
      expect(document.getElementById(REVIEW)).toBeNull();
      expect(h.reinject).not.toHaveBeenCalled();

      closePasteReview();
      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      expect(await readText(h.reinject.mock.calls[0][1][0])).toBe('Call [PERSON_1].');
      expect(turns.isBusy()).toBe(false);
    });

    test('a dialog that falls due while the file review is open waits for it', async () => {
      const turns = createModalTurnQueue();
      const h = harness({}, { withModalTurn: turns.run });

      const done = h.hold([makeFile('a.txt', `Call ${SENTINEL}.`)]);
      await until(() => shadowOf(REVIEW) !== null, 'the review');
      expect(turns.isBusy()).toBe(true);

      let pasteReviewOpen = false;
      const pasteReview = turns.run(async () => {
        pasteReviewOpen = true;
      });
      await pause();
      expect(pasteReviewOpen).toBe(false);

      await click(REVIEW, 'pg-file-cancel-btn');
      await pasteReview;
      expect(pasteReviewOpen).toBe(true);
      // The file review was gone before the other dialog opened.
      expect(document.getElementById(REVIEW)).toBeNull();
      await done;
    });

    test('the unsupported-file question takes a turn', async () => {
      const turns = createModalTurnQueue();
      const h = harness({}, { withModalTurn: turns.run });
      const release = turns.hold();

      const done = h.hold([makeFile('report.doc', 'legacy-doc', 'application/msword')]);
      await pause();
      expect(document.getElementById(DIALOG)).toBeNull();

      release();
      await click(DIALOG, 'pg-file-dialog-cancel');
      await done;
      expect(h.reinject).not.toHaveBeenCalled();
    });

    test('so do the failure questions: a failed scan, and a file that could not be attached', async () => {
      let asked = 0;
      const withModalTurn = <T>(show: () => Promise<T>): Promise<T> => {
        asked += 1;
        return show();
      };
      const h = harness({}, { withModalTurn });
      h.detect.mockResolvedValueOnce({ spans: [], error: 'offscreen document closed' });
      h.reinject.mockReturnValue({ status: 'failed', reason: 'ambiguous' });

      const done = h.hold([makeFile('a.txt', `Call ${SENTINEL}.`)]);
      await click(DIALOG, 'pg-file-dialog-retry');
      expect(asked).toBe(1);
      await click(REVIEW, 'pg-file-confirm-btn');
      await until(() => asked === 3, 'the could-not-attach dialog to ask for its turn');
      await click(DIALOG, 'pg-file-dialog-cancel');
      await done;

      // Scan failure, review, could-not-attach: three questions, three turns.
      expect(asked).toBe(3);
    });

    test('without a turn-taker every dialog opens at once, as before', async () => {
      const h = harness();

      const done = h.hold([makeFile('a.txt', `Call ${SENTINEL}.`)]);
      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      expect(h.reinject).toHaveBeenCalledTimes(1);
    });
  });

  describe('a file with nothing found', () => {
    test('scanned by Local AI and pattern detection: "No personal data found"', async () => {
      const h = harness();
      h.detect.mockResolvedValue({ spans: [], nerParticipated: true });

      await h.hold([makeFile('notes.txt', 'Nothing personal in here.')]);

      expect(noticeText()).toContain('✓ No personal data found in notes.txt');
      expect(noticeText()).not.toContain('Local AI did not run');
    });

    test('scanned by pattern detection alone: the notice says what was not checked', async () => {
      const h = harness();
      h.detect.mockResolvedValue({ spans: [], nerParticipated: false });
      const original = makeFile('notes.txt', 'Nothing a pattern would catch.');

      await h.hold([original]);

      // Still uploaded: nothing was found. But not called clean.
      expect(h.reinject.mock.calls[0][1][0]).toBe(original);
      expect(noticeText()).toContain(
        'Pattern detection found nothing in notes.txt. Local AI did not run, so names, places, and addresses were not checked',
      );
      expect(noticeText()).not.toContain('No personal data found');
    });

    test('Local AI missing from the result altogether counts as not having run', async () => {
      const h = harness();
      h.detect.mockResolvedValue({ spans: [] });

      await h.hold([makeFile('notes.txt', 'Nothing a pattern would catch.')]);

      expect(noticeText()).toContain('Local AI did not run');
      expect(noticeText()).not.toContain('No personal data found');
    });

    test('each file is described by how it was scanned', async () => {
      const h = harness();
      h.detect.mockImplementation(async (text) => ({ spans: [], nerParticipated: !text.includes('patterns only') }));

      await h.hold([makeFile('full.txt', 'checked in full'), makeFile('partial.txt', 'patterns only')]);

      expect(noticeText()).toContain('✓ No personal data found in full.txt');
      expect(noticeText()).toContain('Pattern detection found nothing in partial.txt. Local AI did not run');
    });
  });

  describe('a Word document is rewritten in place or converted to text', () => {
    const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    // Adding an embedded image puts the package outside the Phase 2b allowlist so Phase 2a text export runs.
    const docx = (name: string, body: string, extra: Record<string, string> = { 'word/media/img.png': 'PNG' }): File =>
      makeFile(name, packageBytes({ 'word/document.xml': wordDocument(body), ...extra }), DOCX);
    const paragraph = (text: string): string => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;

    test('an allowlisted .docx is rewritten in place as .docx with metadata stripped', async () => {
      const h = harness();
      const original = makeFile(
        'letter.docx',
        packageBytes({
          'docProps/core.xml': '<cp:coreProperties><dc:creator>Author</dc:creator></cp:coreProperties>',
          'word/document.xml': wordDocument(`<w:p><w:r><w:t>Call </w:t></w:r><w:r><w:t>${SENTINEL}</w:t></w:r></w:p>`),
        }),
        DOCX,
      );

      const done = h.hold([original]);
      await until(() => shadowOf(REVIEW) !== null, 'the review');
      const facts = shadowOf(REVIEW)!.querySelector('.pgfr-facts')!.textContent ?? '';
      expect(facts).toContain('Word document (.docx) — rewritten in place (metadata stripped)');
      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      expect(h.reinject).toHaveBeenCalledTimes(1);
      const [, files] = h.reinject.mock.calls[0];
      expect(files[0].name).toBe('letter.docx');
      expect(files[0].type).toBe(DOCX);
      const raw = await readText(files[0]);
      expect(raw).toContain('[PERSON_1]');
      expect(raw).not.toContain(SENTINEL);
      expect(raw).not.toContain('Author');
    });

    test('an allowlisted .docx with all spans deselected still strips docProps metadata on confirm', async () => {
      const h = harness();
      const original = makeFile(
        'letter.docx',
        packageBytes({
          'docProps/core.xml': '<cp:coreProperties><dc:creator>Author</dc:creator></cp:coreProperties>',
          'word/document.xml': wordDocument(`<w:p><w:r><w:t>Call </w:t></w:r><w:r><w:t>${SENTINEL}</w:t></w:r></w:p>`),
        }),
        DOCX,
      );

      const done = h.hold([original]);
      await until(() => shadowOf(REVIEW) !== null, 'the review');
      const box = shadowOf(REVIEW)!.querySelector('input[type="checkbox"]') as HTMLInputElement;
      box.checked = false;
      box.dispatchEvent(new Event('change', { bubbles: true }));
      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      expect(h.reinject).toHaveBeenCalledTimes(1);
      const [, files] = h.reinject.mock.calls[0];
      expect(files[0]).not.toBe(original);
      expect(files[0].name).toBe('letter.docx');
      const raw = await readText(files[0]);
      expect(raw).not.toContain('Author');
    });

    test('with personal data: the page receives the sanitized .md, never the .docx', async () => {
      const h = harness();
      const original = docx('report.docx', `<w:p><w:r><w:t>Call </w:t></w:r><w:r><w:t>${SENTINEL}</w:t></w:r></w:p>`);

      const done = h.hold([original]);
      await until(() => shadowOf(REVIEW) !== null, 'the review');
      const facts = shadowOf(REVIEW)!.querySelector('.pgfr-facts')!.textContent ?? '';
      expect(facts).toContain('report.docx');
      expect(facts).toContain('report.md');
      expect(facts).toContain('Word document (.docx) — converted to Markdown (.md); formatting not kept');
      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      expect(h.reinject).toHaveBeenCalledTimes(1);
      const [, files] = h.reinject.mock.calls[0];
      expect(files).toHaveLength(1);
      expect(files[0].name).toBe('report.md');
      expect(files[0].type).toBe('text/markdown');
      const text = await readText(files[0]);
      expect(text).toBe('Call [PERSON_1]\n');
      expect(text).not.toContain(SENTINEL);
      expect(h.commitVault).toHaveBeenCalledTimes(1);
      expect(h.recordTokens).toHaveBeenCalledWith(['[PERSON_1]']);
      expect(h.confirmAttached).toHaveBeenCalledWith(['report.md']);
      expect(noticeText()).toContain('1 item(s) replaced in report.md');
      expect(noticeText()).toContain('report.docx as report.md converted to text');
    });

    test('with nothing found: still reviewed, and the converted text goes up with nothing written to the vault', async () => {
      const h = harness();
      const original = docx('minutes.docx', paragraph('Nothing personal in here.'));

      const done = h.hold([original]);
      await until(() => shadowOf(REVIEW) !== null, 'the review');
      const review = shadowOf(REVIEW)!.textContent ?? '';
      expect(review).toContain('Converted to text — formatting, images, metadata, and hidden content are not kept.');
      expect(review).toContain('No personal data was found in this file.');
      await click(REVIEW, 'pg-file-confirm-btn');
      await done;

      const [, files] = h.reinject.mock.calls[0];
      expect(files[0]).not.toBe(original);
      expect(files[0].name).toBe('minutes.md');
      expect(await readText(files[0])).toBe('Nothing personal in here.\n');
      expect(h.commitVault).not.toHaveBeenCalled();
      expect(h.commitEntityMap).not.toHaveBeenCalled();
      expect(h.recordTokens).not.toHaveBeenCalled();
      expect(noticeText()).toContain('minutes.docx as minutes.md converted to text; formatting not kept');
      expect(noticeText()).not.toContain('No personal data found');
    });

    test('"Upload original" hands back the .docx itself, by the user’s choice', async () => {
      const h = harness();
      const original = docx('minutes.docx', paragraph('Nothing personal in here.'));

      const done = h.hold([original]);
      await click(REVIEW, 'pg-file-original-btn');
      await done;

      expect(h.reinject.mock.calls[0][1][0]).toBe(original);
      expect(noticeText()).toContain('minutes.docx uploaded as it is, not sanitized');
    });

    test('a package with macros is not converted and follows the unsupported-file flow', async () => {
      const h = harness();

      const done = h.hold([docx('macro.docx', paragraph('x'), { 'word/vbaProject.bin': 'macro' })]);
      await until(() => shadowOf(DIALOG) !== null, 'the unsupported-file dialog');
      expect(shadowOf(DIALOG)!.textContent).toContain('macros');
      await click(DIALOG, 'pg-file-dialog-cancel');
      await done;

      expect(h.reinject).not.toHaveBeenCalled();
      expect(document.getElementById(REVIEW)).toBeNull();
    });
  });

  test('with the vault off the conversation map is extended and no vault is written', async () => {
    const h = harness({ identityVaultEnabled: false });

    const done = h.hold([makeFile('a.txt', `Call ${SENTINEL}.`)]);
    await click(REVIEW, 'pg-file-confirm-btn');
    await done;

    expect(h.commitVault).not.toHaveBeenCalled();
    expect(h.commitEntityMap).toHaveBeenCalledTimes(1);
    expect(h.entityMap.toStored()).toEqual({ '[PERSON_1]': SENTINEL });
  });

  test('a dropped folder is not uploaded and not called clean', async () => {
    const h = harness();

    await h.flow.handle(heldUpload([], 'drop', true));

    expect(h.reinject).not.toHaveBeenCalled();
    expect(noticeText()).toContain('The dropped folder was not uploaded.');
  });
});
