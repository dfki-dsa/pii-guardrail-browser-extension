/** @jest-environment jsdom */

import '../helpers/jsdom-globals';
import { parseDocument, scanSegmentsFor } from '../../src/shared/file-formats';
import type { Segment, SegmentSpan } from '../../src/shared/file-formats';
import { findManualSpans } from '../../src/shared/file-review/review-groups';
import type { EntityType } from '../../src/shared/message-types';
import { FileReviewOverlay } from '../../src/ui/file-review-overlay/file-review-overlay';
import {
  NEW_IDENTITY_CONFIRM_THRESHOLD,
  mountFileReview,
  type FileReviewCallbacks,
  type FileReviewModel,
  type FileReviewPreview,
} from '../../src/ui/file-review-overlay/file-review-view';

/** Detected spans for every occurrence of each needle, as a scan would report them. */
function detected(segments: readonly Segment[], needles: Array<[string, EntityType]>): SegmentSpan[] {
  const spans: SegmentSpan[] = [];
  for (const [needle, type] of needles) {
    for (const span of findManualSpans(segments, needle, type, spans)) {
      const segment = segments[span.segmentIndex];
      const schema = segment.role === 'key' || segment.role === 'header';
      spans.push({
        ...span,
        source: 'ner',
        score: 0.9,
        selectedByDefault: !(schema && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(segment.value.trim())),
      });
    }
  }
  return spans;
}

function okPreview(overrides: Partial<FileReviewPreview> = {}): FileReviewPreview {
  return { ok: true, filename: 'people.csv', newIdentities: 0, typeChanges: 0, formulaGuarded: 0, ...overrides };
}

function setup(
  source = 'id,name,note\n1,Jane Doe,met Bob\n2,Jane Doe,alone\n',
  needles: Array<[string, EntityType]> = [
    ['Jane Doe', 'PERSON'],
    ['Bob', 'PERSON'],
  ],
  modelOverrides: Partial<FileReviewModel> = {},
  preview: (spans: SegmentSpan[]) => FileReviewPreview = () => okPreview(),
  labels?: Parameters<typeof mountFileReview>[3],
) {
  const doc = parseDocument(modelOverrides.format ?? 'csv', source);
  const { segments } = scanSegmentsFor(doc, 'people.csv');
  const callbacks: jest.Mocked<Required<FileReviewCallbacks>> = {
    preview: jest.fn(preview),
    onConfirm: jest.fn(),
    onUploadOriginal: jest.fn(),
    onCancel: jest.fn(),
    onAddToAllowlist: jest.fn(),
    onAddToBlocklist: jest.fn(),
  };
  const root = document.createElement('div');
  document.body.append(root);
  const handle = mountFileReview(
    root,
    {
      fileName: 'people.csv',
      format: 'csv',
      fallbackPlainText: doc.fallbackPlainText,
      nerParticipated: true,
      segments,
      spans: detected(segments, needles),
      replacementMode: 'placeholder',
      vaultEnabled: true,
      ...modelOverrides,
    },
    callbacks,
    labels,
  );
  const rows = (): HTMLElement[] => Array.from(root.querySelectorAll<HTMLElement>('.pgfr-row'));
  const button = (id: string): HTMLButtonElement => root.querySelector(`#${id}`) as HTMLButtonElement;
  return { root, callbacks, handle, rows, button, segments };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('file review', () => {
  test('shows one row per identity with its count, not one per occurrence', () => {
    const { rows } = setup();

    expect(rows()).toHaveLength(2);
    expect(rows()[0].querySelector('.pgfr-value')?.textContent).toBe('Jane Doe');
    expect(rows()[0].querySelector('.pgfr-times')?.textContent).toBe('× 2');
    expect(rows()[1].querySelector('.pgfr-value')?.textContent).toBe('Bob');
    expect(rows()[0].querySelector('.pgfr-type')?.textContent).toBe('PERSON');
  });

  test('shows snippets with the match marked, and never the whole file', () => {
    const long = `id,note\n1,${'filler '.repeat(400)}Jane Doe${' more'.repeat(400)}\n`;
    const { root } = setup(long, [['Jane Doe', 'PERSON']]);

    expect(root.querySelector('.pgfr-snippets mark')?.textContent).toBe('Jane Doe');
    expect(root.textContent!.length).toBeLessThan(2000);
  });

  test('states the facts of the scan: file, format, who checked, what replaces', () => {
    const { root } = setup();
    const facts = root.querySelector('.pgfr-facts')!.textContent!;

    expect(facts).toContain('people.csv');
    expect(facts).toContain('CSV (.csv) — structured');
    expect(facts).toContain('Local AI and pattern detection');
    expect(facts).toContain('Typed placeholders');
    expect(facts).toContain('New identities');
  });

  test('shows the new file name when the selection renames the file', () => {
    const { root } = setup(undefined, undefined, {}, () => okPreview({ filename: '[PERSON_1].csv' }));
    const facts = root.querySelector('.pgfr-facts')!.textContent!;

    expect(facts).toContain('people.csv');
    expect(facts).toContain('[PERSON_1].csv');
  });

  test('says when names were not checked', () => {
    const { root } = setup(undefined, undefined, { nerParticipated: false });

    expect(root.textContent).toContain('Pattern detection only — names, places and addresses were not checked');
    expect(root.querySelectorAll('.pgfr-note')).toHaveLength(1);
  });

  test('says when the file was read as plain text and that placeholders are forced', () => {
    const { root } = setup(undefined, undefined, {
      fallbackPlainText: true,
      fallbackReason: 'The file could not be read as delimited text.',
      replacementMode: 'synthetic',
    });

    expect(root.textContent).toContain('as plain text; structure not guaranteed');
    expect(root.textContent).toContain('The file could not be read as delimited text.');
    expect(root.querySelector('.pgfr-facts')!.textContent).toContain('Typed placeholders');
  });

  test('names synthetic mode for what it is', () => {
    const { root } = setup(undefined, undefined, { replacementMode: 'synthetic' });

    expect(root.querySelector('.pgfr-facts')!.textContent).toContain('Synthetic values');
  });

  test('shows type changes and formula guards from the dry run', () => {
    const { root } = setup(undefined, undefined, {}, () => okPreview({ typeChanges: 2, formulaGuarded: 1 }));
    const facts = root.querySelector('.pgfr-facts')!.textContent!;

    expect(facts).toContain('2 numbers will become text');
    expect(facts).toContain('1 cell will get a leading apostrophe');
  });

  test('a key or header found only by NER starts unselected, with its badge', () => {
    const { rows } = setup('name,email\nJane Doe,jane@example.com\n', [
      ['name', 'PERSON'],
      ['Jane Doe', 'PERSON'],
    ]);
    const header = rows().find((row) => row.dataset.role === 'header')!;
    const value = rows().find((row) => row.dataset.role === 'value')!;

    expect((header.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(false);
    expect(header.textContent).toContain('Column header');
    expect((value.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(true);
  });

  test('confirm hands back every occurrence of the selected rows only', () => {
    const { rows, button, callbacks } = setup();
    const bob = rows()[1].querySelector('input[type="checkbox"]') as HTMLInputElement;
    bob.checked = false;
    bob.dispatchEvent(new Event('change'));

    button('pg-file-confirm-btn').click();

    expect(callbacks.onConfirm).toHaveBeenCalledTimes(1);
    expect(callbacks.onConfirm.mock.calls[0][0].map((span) => span.text)).toEqual(['Jane Doe', 'Jane Doe']);
  });

  test('every change of selection is dry-run before it can be confirmed', () => {
    const { rows, callbacks } = setup();
    const calls = callbacks.preview.mock.calls.length;
    const box = rows()[0].querySelector('input[type="checkbox"]') as HTMLInputElement;
    box.checked = false;
    box.dispatchEvent(new Event('change'));

    expect(callbacks.preview.mock.calls.length).toBe(calls + 1);
    expect(callbacks.preview.mock.calls[calls][0].map((span) => span.text)).toEqual(['Bob']);
  });

  test('a selection that cannot be rebuilt blocks confirm and says why', () => {
    const { root, button, callbacks } = setup(undefined, undefined, {}, () =>
      okPreview({ ok: false, reason: 'Two different keys in one object would both become "[PERSON_1]".' }),
    );

    expect(button('pg-file-confirm-btn').disabled).toBe(true);
    expect(root.querySelector('.pgfr-note[data-tone="danger"]')?.textContent).toContain('Two different keys');
    button('pg-file-confirm-btn').click();
    expect(callbacks.onConfirm).not.toHaveBeenCalled();
  });

  test(`more than ${NEW_IDENTITY_CONFIRM_THRESHOLD} new identities needs a second, explicit confirmation`, () => {
    const { root, button, callbacks } = setup(undefined, undefined, {}, () =>
      okPreview({ newIdentities: NEW_IDENTITY_CONFIRM_THRESHOLD + 1 }),
    );
    const confirm = button('pg-file-confirm-btn');
    const ack = root.querySelector('#pg-file-ack') as HTMLInputElement;

    expect(confirm.disabled).toBe(true);
    expect(root.querySelector('.pgfr-ack')!.textContent).toContain('201 new identities');
    confirm.click();
    expect(callbacks.onConfirm).not.toHaveBeenCalled();

    ack.checked = true;
    ack.dispatchEvent(new Event('change'));
    expect(confirm.disabled).toBe(false);
    confirm.click();
    expect(callbacks.onConfirm).toHaveBeenCalledTimes(1);
  });

  test(`${NEW_IDENTITY_CONFIRM_THRESHOLD} new identities or fewer needs none`, () => {
    const { root, button } = setup(undefined, undefined, {}, () =>
      okPreview({ newIdentities: NEW_IDENTITY_CONFIRM_THRESHOLD }),
    );

    expect(button('pg-file-confirm-btn').disabled).toBe(false);
    expect((root.querySelector('.pgfr-ack') as HTMLElement).style.display).toBe('none');
  });

  test('a manual addition marks every occurrence, not the first', () => {
    const { root, rows, button, callbacks } = setup('id,note\n1,Project Falcon\n2,about project falcon\n', []);
    expect(rows()).toHaveLength(0);
    expect(root.textContent).toContain('No personal data was found in this file.');

    (root.querySelector('.pgfr-add input[type="text"]') as HTMLInputElement).value = 'project falcon';
    (root.querySelector('.pgfr-add select') as HTMLSelectElement).value = 'ORGANIZATION';
    button('pg-file-add-btn').click();

    expect(rows()).toHaveLength(1);
    expect(rows()[0].querySelector('.pgfr-times')?.textContent).toBe('× 2');
    expect(rows()[0].textContent).toContain('Added');
    button('pg-file-confirm-btn').click();
    expect(callbacks.onConfirm.mock.calls[0][0].map((span) => [span.entity_type, span.source])).toEqual([
      ['ORGANIZATION', 'manual'],
      ['ORGANIZATION', 'manual'],
    ]);
    expect(callbacks.onAddToBlocklist).not.toHaveBeenCalled();
  });

  test('"Always flag this" also adds the text to the blocklist', () => {
    const { root, button, callbacks } = setup('id,note\n1,Project Falcon\n', []);
    (root.querySelector('.pgfr-add input[type="text"]') as HTMLInputElement).value = 'Project Falcon';
    (root.querySelector('.pgfr-add label input[type="checkbox"]') as HTMLInputElement).checked = true;

    button('pg-file-add-btn').click();

    expect(callbacks.onAddToBlocklist).toHaveBeenCalledWith('Project Falcon', 'PERSON');
  });

  test('a manual addition that is not in the file adds nothing and says so', () => {
    const { root, rows, button } = setup();
    (root.querySelector('.pgfr-add input[type="text"]') as HTMLInputElement).value = 'Nobody Here';

    button('pg-file-add-btn').click();

    expect(rows()).toHaveLength(2);
    expect(root.querySelector('.pgfr-add-status')?.textContent).toContain('does not occur');
  });

  test('"Never flag" allowlists the value and drops its row', () => {
    const { rows, callbacks } = setup();
    (rows()[1].querySelector('button.pgfr-link') as HTMLButtonElement).click();

    expect(callbacks.onAddToAllowlist).toHaveBeenCalledWith('Bob');
    expect(rows().map((row) => row.querySelector('.pgfr-value')?.textContent)).toEqual(['Jane Doe']);
  });

  test('select none and select all', () => {
    const { root, rows, button, callbacks } = setup();
    const links = Array.from(root.querySelectorAll<HTMLButtonElement>('.pgfr-tools button'));

    links[1].click();
    expect(rows().every((row) => row.dataset.selected === 'false')).toBe(true);
    links[0].click();
    expect(rows().every((row) => row.dataset.selected === 'true')).toBe(true);
    button('pg-file-confirm-btn').click();
    expect(callbacks.onConfirm.mock.calls[0][0]).toHaveLength(3);
  });

  test('file content is rendered as text, never as markup', () => {
    const { root } = setup('id,note\n1,<img src=x onerror=alert(1)> Jane Doe\n', [
      ['<img src=x onerror=alert(1)>', 'MISC'],
    ]);

    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('.pgfr-value')?.textContent).toBe('<img src=x onerror=alert(1)>');
  });

  test('cancel and upload original are separate, explicit actions', () => {
    const { button, callbacks } = setup();

    button('pg-file-original-btn').click();
    button('pg-file-cancel-btn').click();

    expect(callbacks.onUploadOriginal).toHaveBeenCalledTimes(1);
    expect(callbacks.onCancel).toHaveBeenCalledTimes(1);
    expect(callbacks.onConfirm).not.toHaveBeenCalled();
  });

  test('the standalone sanitizer relabels the actions and has no "upload original"', () => {
    const { button } = setup(undefined, undefined, {}, undefined, {
      confirm: 'Download sanitized file',
      original: null,
      cancel: 'Close',
    });

    expect(button('pg-file-confirm-btn').textContent).toBe('Download sanitized file');
    expect(button('pg-file-original-btn')).toBeNull();
    expect(button('pg-file-cancel-btn').textContent).toBe('Close');
  });

  test('shows the position in a queue of several files', () => {
    const { root } = setup(undefined, undefined, { position: { index: 1, total: 3 } });

    expect(root.querySelector('.pgfr-queue')?.textContent).toBe('File 2 of 3');
  });

  test('renders a long list in pages', () => {
    const names = Array.from({ length: 250 }, (_, i) => `Person${String(i).padStart(3, '0')}x`);
    const source = `id,name\n${names.map((name, i) => `${i},${name}`).join('\n')}\n`;
    const { root, rows } = setup(source, names.map((name): [string, EntityType] => [name, 'PERSON']));

    expect(rows()).toHaveLength(200);
    (root.querySelector('.pgfr-empty button') as HTMLButtonElement).click();
    expect(rows()).toHaveLength(250);
  });
});

describe('FileReviewOverlay', () => {
  const originalAttachShadow = HTMLElement.prototype.attachShadow;

  beforeEach(() => {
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

  function show() {
    const doc = parseDocument('txt', 'Call Jane Doe.');
    const overlay = new FileReviewOverlay(
      {
        fileName: 'note.txt',
        format: 'txt',
        fallbackPlainText: false,
        nerParticipated: true,
        segments: doc.segments,
        spans: detected(doc.segments, [['Jane Doe', 'PERSON']]),
        replacementMode: 'placeholder',
        vaultEnabled: false,
      },
      { preview: () => okPreview({ filename: 'note.txt' }) },
    );
    const decision = overlay.show();
    const host = document.getElementById('pg-file-review-host') as HTMLElement;
    return { decision, host, shadow: host.shadowRoot as ShadowRoot };
  }

  test('mounts in a closed shadow root and resolves with the approved spans', async () => {
    const { decision, shadow } = show();

    expect(HTMLElement.prototype.attachShadow).toHaveBeenCalledWith({ mode: 'closed' });
    (shadow.querySelector('#pg-file-confirm-btn') as HTMLButtonElement).click();

    const result = await decision;
    expect(result.action).toBe('replace');
    expect(result.action === 'replace' && result.spans.map((span) => span.text)).toEqual(['Jane Doe']);
    expect(document.getElementById('pg-file-review-host')).toBeNull();
  });

  test('Escape is cancel, and Enter confirms nothing', async () => {
    const { decision } = show();

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(document.getElementById('pg-file-review-host')).not.toBeNull();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

    await expect(decision).resolves.toEqual({ action: 'cancel' });
    expect(document.getElementById('pg-file-review-host')).toBeNull();
  });

  test('"Upload original" is its own decision', async () => {
    const { decision, shadow } = show();

    (shadow.querySelector('#pg-file-original-btn') as HTMLButtonElement).click();

    await expect(decision).resolves.toEqual({ action: 'upload-original' });
  });
});
