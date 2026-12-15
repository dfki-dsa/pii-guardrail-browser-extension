/** @jest-environment jsdom */

import {
  decidePasteOwner,
  describePaste,
  isNamesOnlyText,
  isReinjecting,
  whileReinjecting,
} from '../../src/content/paste-coordinator';
import { PasteInterceptor, type PasteInterceptorCallbacks } from '../../src/content/paste-interceptor';
import type { SiteAdapter } from '../../src/content/site-adapters/adapter-interface';
import { DEFAULT_SETTINGS } from '../../src/shared/constants';

const csv = { name: 'contacts.csv', type: 'text/csv' };
const pdf = { name: 'report.pdf', type: 'application/pdf' };
const png = { name: 'image.png', type: 'image/png' };
const screenshot = { name: 'image', type: 'image/png' };
const TEXT = 'Please summarise the attached list of customers.';

describe('isNamesOnlyText', () => {
  test('empty or blank text says nothing of its own', () => {
    expect(isNamesOnlyText('', [csv])).toBe(true);
    expect(isNamesOnlyText('  \r\n ', [csv])).toBe(true);
  });

  test('the files’ own names and paths are names only', () => {
    expect(isNamesOnlyText('contacts.csv', [csv])).toBe(true);
    expect(isNamesOnlyText('CONTACTS.CSV', [csv])).toBe(true);
    expect(isNamesOnlyText('C:\\Users\\jane\\Desktop\\contacts.csv', [csv])).toBe(true);
    expect(isNamesOnlyText('/home/jane/contacts.csv\n/home/jane/report.pdf', [csv, pdf])).toBe(true);
    expect(isNamesOnlyText('file:///home/jane/contacts.csv', [csv])).toBe(true);
  });

  test('anything else is text of its own', () => {
    expect(isNamesOnlyText(TEXT, [csv])).toBe(false);
    expect(isNamesOnlyText('contacts.csv\nand a note', [csv])).toBe(false);
    expect(isNamesOnlyText('other.csv', [csv])).toBe(false);
  });
});

describe('decidePasteOwner: the precedence table', () => {
  test('no files: the text path, whatever the text', () => {
    expect(decidePasteOwner({ files: [], text: TEXT }, true)).toBe('text');
    expect(decidePasteOwner({ files: [], text: '' }, true)).toBe('text');
  });

  test('a non-image file with names only: the file guard', () => {
    expect(decidePasteOwner({ files: [csv], text: '' }, true)).toBe('files');
    expect(decidePasteOwner({ files: [csv], text: 'contacts.csv' }, true)).toBe('files');
    expect(decidePasteOwner({ files: [pdf, png], text: '' }, true)).toBe('files');
  });

  test('a non-image file with other text: both, and neither is dropped', () => {
    expect(decidePasteOwner({ files: [csv], text: TEXT }, true)).toBe('both');
    expect(decidePasteOwner({ files: [png, csv], text: TEXT }, true)).toBe('both');
  });

  test('images only with other text: the text path, as for a spreadsheet copy', () => {
    expect(decidePasteOwner({ files: [png], text: 'Name\tCity\nJane\tBerlin' }, true)).toBe('text');
    expect(decidePasteOwner({ files: [screenshot], text: 'x' }, true)).toBe('text');
  });

  test('images only with names only: the file guard’s unsupported-image flow', () => {
    expect(decidePasteOwner({ files: [png], text: '' }, true)).toBe('files');
    expect(decidePasteOwner({ files: [screenshot], text: '' }, true)).toBe('files');
    expect(decidePasteOwner({ files: [png], text: 'image.png' }, true)).toBe('files');
  });

  test('with the guard off every row is the text path', () => {
    for (const files of [[], [csv], [png], [csv, png]]) {
      for (const text of ['', 'contacts.csv', TEXT]) {
        expect(decidePasteOwner({ files, text }, false)).toBe('text');
      }
    }
  });
});

describe('describePaste', () => {
  test('copies files and text out of the event', () => {
    const file = new File(['a'], 'a.txt', { type: 'text/plain' });
    const event = { clipboardData: { files: [file], getData: () => 'a.txt' } } as unknown as ClipboardEvent;

    expect(describePaste(event)).toEqual({ files: [file], fileObjects: [file], text: 'a.txt' });
  });

  test('a clipboard that cannot be read carries nothing', () => {
    const event = {
      clipboardData: {
        get files(): never {
          throw new Error('denied');
        },
        getData: () => 'x',
      },
    } as unknown as ClipboardEvent;

    expect(describePaste(event)).toEqual({ files: [], fileObjects: [], text: '' });
    expect(describePaste({ clipboardData: null } as unknown as ClipboardEvent).files).toEqual([]);
  });
});

describe('the re-injection flag', () => {
  test('is set only for the duration of the dispatch, and restored if it throws', () => {
    expect(isReinjecting()).toBe(false);
    expect(whileReinjecting(() => isReinjecting())).toBe(true);
    expect(isReinjecting()).toBe(false);
    expect(() =>
      whileReinjecting(() => {
        throw new Error('listener failed');
      }),
    ).toThrow('listener failed');
    expect(isReinjecting()).toBe(false);
  });
});

describe('PasteInterceptor and the coordinator', () => {
  const baseAdapter: SiteAdapter = {
    name: 'test',
    getInputElement: () => null,
    getResponseElements: () => [],
    insertText: jest.fn(),
    observeResponses: jest.fn() as unknown as SiteAdapter['observeResponses'],
  };

  const makeCallbacks = (): PasteInterceptorCallbacks & Record<string, jest.Mock> => ({
    onAnalyzing: jest.fn(),
    onNoPii: jest.fn(),
    onPiiDetected: jest.fn(),
    onError: jest.fn(),
    onCanceled: jest.fn(),
    onComposerLookup: jest.fn(),
  });

  function pasteInto(input: HTMLElement, text: string, files: File[] = []): ClipboardEvent {
    const event = new Event('paste', { bubbles: true, cancelable: true, composed: true }) as ClipboardEvent;
    Object.defineProperty(event, 'clipboardData', { value: { getData: () => text, files } });
    input.dispatchEvent(event);
    return event;
  }

  let input: HTMLDivElement;
  let interceptor: PasteInterceptor | null = null;

  beforeEach(() => {
    jest.resetAllMocks();
    document.body.replaceChildren();
    (chrome.storage.local.get as jest.Mock).mockResolvedValue({ pg_settings: DEFAULT_SETTINGS });
    input = document.createElement('div');
    input.contentEditable = 'true';
    document.body.append(input);
  });

  afterEach(() => {
    interceptor?.stop();
    interceptor = null;
  });

  function start(guardActive: boolean | null): PasteInterceptorCallbacks & Record<string, jest.Mock> {
    const callbacks = makeCallbacks();
    interceptor = new PasteInterceptor(
      { ...baseAdapter, getInputElement: () => input },
      callbacks,
      guardActive === null
        ? {}
        : { pasteOwner: (event) => decidePasteOwner(describePaste(event), guardActive) },
    );
    interceptor.start();
    return callbacks;
  }

  const file = new File(['name\nJane Doe\n'], 'contacts.csv', { type: 'text/csv' });

  test('with the guard off, a paste that carries files is taken for its text exactly as before', async () => {
    const withoutCoordinator = start(null);
    const first = pasteInto(input, TEXT, [file]);
    await Promise.resolve();
    expect(first.defaultPrevented).toBe(true);
    expect(withoutCoordinator.onAnalyzing).toHaveBeenCalledTimes(1);
    interceptor?.stop();

    const guardOff = start(false);
    const second = pasteInto(input, TEXT, [file]);
    await Promise.resolve();
    expect(second.defaultPrevented).toBe(true);
    expect(guardOff.onAnalyzing).toHaveBeenCalledTimes(1);
  });

  test('with the guard on, a file-only paste is left to the file guard', async () => {
    const callbacks = start(true);
    const event = pasteInto(input, 'contacts.csv', [file]);
    await Promise.resolve();

    expect(event.defaultPrevented).toBe(false);
    expect(callbacks.onAnalyzing).not.toHaveBeenCalled();
  });

  test('with the guard on, files plus other text still sends the text through review', async () => {
    const callbacks = start(true);
    const event = pasteInto(input, TEXT, [file]);
    await Promise.resolve();

    expect(event.defaultPrevented).toBe(true);
    expect(callbacks.onAnalyzing).toHaveBeenCalledTimes(1);
  });

  test('with the guard on, a text-only paste is unchanged', async () => {
    const callbacks = start(true);
    const event = pasteInto(input, TEXT);
    await Promise.resolve();

    expect(event.defaultPrevented).toBe(true);
    expect(callbacks.onAnalyzing).toHaveBeenCalledTimes(1);
  });

  test('ignores a paste dispatched while files are being re-injected', async () => {
    const callbacks = start(true);
    const event = whileReinjecting(() => pasteInto(input, TEXT));
    await Promise.resolve();

    expect(event.defaultPrevented).toBe(false);
    expect(callbacks.onAnalyzing).not.toHaveBeenCalled();
  });
});
