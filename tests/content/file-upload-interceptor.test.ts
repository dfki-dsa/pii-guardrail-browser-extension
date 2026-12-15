/** @jest-environment jsdom */

import {
  FileUploadInterceptor,
  acceptAdmits,
  type HeldUpload,
} from '../../src/content/file-upload-interceptor';
import { isReinjecting } from '../../src/content/paste-coordinator';

// jsdom has no usable DataTransfer and a file input's `files` cannot be
// assigned, so these tests give inputs a settable `files` and prove the
// interceptor's logic, not browser behaviour. The Playwright harness covers
// the real thing.
function fileInput(attributes: Record<string, string> = {}): HTMLInputElement {
  const input = document.createElement('input');
  input.type = 'file';
  for (const [name, value] of Object.entries(attributes)) input.setAttribute(name, value);
  let files: File[] = [];
  Object.defineProperty(input, 'files', {
    configurable: true,
    get: () => files,
    set: (next: File[]) => {
      files = next;
    },
  });
  Object.defineProperty(input, 'value', {
    configurable: true,
    get: () => (files.length > 0 ? `C:\\fakepath\\${files[0].name}` : ''),
    set: (next: string) => {
      if (next === '') files = [];
    },
  });
  return input;
}

function select(input: HTMLInputElement, files: File[], types: string[] = ['input', 'change']): Event[] {
  (input as unknown as { files: File[] }).files = files;
  return types.map((type) => {
    const event = new Event(type, { bubbles: true, composed: type === 'input' });
    input.dispatchEvent(event);
    return event;
  });
}

const csv = new File(['name\nJane Doe\n'], 'contacts.csv', { type: 'text/csv' });
const json = new File(['{}'], 'data.json', { type: 'application/json' });
const png = new File(['x'], 'shot.png', { type: 'image/png' });

describe('FileUploadInterceptor', () => {
  let active: boolean;
  let held: HeldUpload[];
  let hint: HTMLInputElement | null;
  let composer: HTMLElement | null;
  let interceptor: FileUploadInterceptor;
  let pageListener: jest.Mock;

  /** Where jsdom says the page is, in the form a held upload records it. */
  const here = (): string => window.location.origin + window.location.pathname + window.location.search;

  beforeEach(() => {
    document.body.replaceChildren();
    window.history.replaceState(null, '', '/');
    active = true;
    held = [];
    hint = null;
    composer = null;
    pageListener = jest.fn();
    interceptor = new FileUploadInterceptor({
      adapter: { getFileInput: () => hint, getInputElement: () => composer },
      isActive: () => active,
      onHeld: (upload) => held.push(upload),
      assignFiles: (input, files) => {
        (input as unknown as { files: File[] }).files = [...files];
        return true;
      },
    });
    interceptor.start();
    // A page listening the way a framework does: delegated, at the document.
    document.addEventListener('input', pageListener);
    document.addEventListener('change', pageListener);
    document.addEventListener('drop', pageListener);
    document.addEventListener('paste', pageListener);
  });

  afterEach(() => {
    interceptor.stop();
    document.removeEventListener('input', pageListener);
    document.removeEventListener('change', pageListener);
    document.removeEventListener('drop', pageListener);
    document.removeEventListener('paste', pageListener);
  });

  describe('file input', () => {
    test('holds the files, empties the input synchronously, and the page hears nothing', () => {
      const input = fileInput();
      document.body.append(input);

      select(input, [csv, json]);

      expect(held).toHaveLength(1);
      expect(held[0]).toEqual({
        files: [csv, json],
        entry: 'input',
        sourceInput: input,
        eventTarget: input,
        containsDirectory: false,
        originUrl: here(),
        originComposer: null,
        targetInputAtHold: input,
      });
      expect(input.files).toHaveLength(0);
      expect(input.value).toBe('');
      expect(pageListener).not.toHaveBeenCalled();
    });

    test('one selection is held once although it fires both input and change', () => {
      const input = fileInput();
      document.body.append(input);

      select(input, [csv]);

      expect(held).toHaveLength(1);
    });

    test('holds a selection announced by change alone', () => {
      const input = fileInput();
      document.body.append(input);

      select(input, [csv], ['change']);

      expect(held).toHaveLength(1);
      expect(pageListener).not.toHaveBeenCalled();
    });

    test('an input inside an open shadow root is found through the composed path', () => {
      const host = document.createElement('div');
      document.body.append(host);
      const input = fileInput();
      host.attachShadow({ mode: 'open' }).append(input);

      // `change` does not cross the shadow boundary; `input` does.
      select(input, [csv], ['input']);

      expect(held).toHaveLength(1);
      expect(held[0].sourceInput).toBe(input);
      expect(input.files).toHaveLength(0);
    });

    test('ignores other inputs and empty selections', () => {
      const text = document.createElement('input');
      text.type = 'text';
      const empty = fileInput();
      document.body.append(text, empty);

      text.dispatchEvent(new Event('input', { bubbles: true }));
      select(empty, []);

      expect(held).toEqual([]);
      expect(pageListener).toHaveBeenCalledTimes(3);
    });

    test('passes through untouched while inactive: before settings load, or when disabled', () => {
      active = false;
      const input = fileInput();
      document.body.append(input);

      select(input, [csv]);

      expect(held).toEqual([]);
      expect(input.files).toEqual([csv]);
      expect(pageListener).toHaveBeenCalledTimes(2);
    });
  });

  describe('drop', () => {
    function drop(target: Element, files: File[], options: { types?: string[]; directory?: boolean } = {}): Event {
      const event = new Event('drop', { bubbles: true, cancelable: true, composed: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: {
          types: options.types ?? ['Files'],
          files,
          items: [
            ...files.map(() => ({ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false }) })),
            ...(options.directory ? [{ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }) }] : []),
          ],
        },
      });
      target.dispatchEvent(event);
      return event;
    }

    test('holds dropped files and keeps the drop from the page', () => {
      const zone = document.createElement('div');
      document.body.append(zone);

      const event = drop(zone, [csv]);

      expect(event.defaultPrevented).toBe(true);
      expect(pageListener).not.toHaveBeenCalled();
      expect(held).toEqual([
        {
          files: [csv],
          entry: 'drop',
          sourceInput: null,
          eventTarget: zone,
          containsDirectory: false,
          originUrl: here(),
          originComposer: null,
          targetInputAtHold: null,
        },
      ]);
    });

    test('records the chat, the message box and the one file input it would go back through', () => {
      const zone = document.createElement('div');
      const box = document.createElement('textarea');
      const only = fileInput();
      document.body.append(zone, box, only);
      composer = box;
      window.history.pushState(null, '', '/c/first?model=x#top');

      drop(zone, [csv]);

      expect(held[0].originUrl).toBe('http://localhost/c/first?model=x');
      expect(held[0].originComposer).toBe(box);
      expect(held[0].targetInputAtHold).toBe(only);
    });

    test('records no target input when several could take the files', () => {
      const zone = document.createElement('div');
      document.body.append(zone, fileInput(), fileInput());

      drop(zone, [csv]);

      expect(held[0].targetInputAtHold).toBeNull();
    });

    test('reports a dropped folder', () => {
      const zone = document.createElement('div');
      document.body.append(zone);

      drop(zone, [], { directory: true });

      expect(held).toHaveLength(1);
      expect(held[0].containsDirectory).toBe(true);
      expect(held[0].files).toEqual([]);
    });

    /** A drop as Chrome reports it: the folder is in `files` too, as a file with no type. */
    function dropLikeChrome(target: Element, entries: Array<File | { folder: string }>, itemsMatch = true): void {
      const event = new Event('drop', { bubbles: true, cancelable: true, composed: true });
      const files = entries.map((entry) => (entry instanceof File ? entry : new File([], entry.folder)));
      const items = entries.map((entry) => ({
        kind: 'file',
        webkitGetAsEntry: () =>
          entry instanceof File ? { isDirectory: false, name: entry.name } : { isDirectory: true, name: entry.folder },
      }));
      Object.defineProperty(event, 'dataTransfer', {
        value: { types: ['Files'], files, items: itemsMatch ? items : [...items, { kind: 'string' }, ...items.slice(0, 1)] },
      });
      target.dispatchEvent(event);
    }

    test('a dropped folder is reported as a folder and not held as a file', () => {
      const zone = document.createElement('div');
      document.body.append(zone);
      const note = new File(['hi'], 'a.txt', { type: 'text/plain' });

      dropLikeChrome(zone, [{ folder: 'reports' }, note]);

      expect(held[0].containsDirectory).toBe(true);
      expect(held[0].files).toEqual([note]);
    });

    test('a folder is still left out when the items and files do not line up', () => {
      const zone = document.createElement('div');
      document.body.append(zone);
      const note = new File(['hi'], 'a.txt', { type: 'text/plain' });

      dropLikeChrome(zone, [note, { folder: 'reports' }], false);

      expect(held[0].containsDirectory).toBe(true);
      expect(held[0].files).toEqual([note]);
    });

    test('a drag that carries text and no files is left alone', () => {
      const zone = document.createElement('div');
      document.body.append(zone);

      const event = drop(zone, [], { types: ['text/plain'] });

      expect(event.defaultPrevented).toBe(false);
      expect(held).toEqual([]);
      expect(pageListener).toHaveBeenCalledTimes(1);
    });

    test('passes through while inactive', () => {
      active = false;
      const zone = document.createElement('div');
      document.body.append(zone);

      const event = drop(zone, [csv]);

      expect(event.defaultPrevented).toBe(false);
      expect(held).toEqual([]);
    });
  });

  describe('paste', () => {
    function paste(target: Element, files: File[], text: string): Event {
      const event = new Event('paste', { bubbles: true, cancelable: true, composed: true });
      Object.defineProperty(event, 'clipboardData', { value: { files, getData: () => text } });
      target.dispatchEvent(event);
      return event;
    }

    let execCommand: jest.Mock;

    beforeEach(() => {
      execCommand = jest.fn(() => true);
      (document as unknown as { execCommand: unknown }).execCommand = execCommand;
    });

    test('a file-only paste is held', () => {
      const event = paste(document.body, [csv], 'contacts.csv');

      expect(event.defaultPrevented).toBe(true);
      expect(held).toHaveLength(1);
      expect(held[0].entry).toBe('paste');
      expect(held[0].files).toEqual([csv]);
      expect(execCommand).not.toHaveBeenCalled();
      expect(pageListener).not.toHaveBeenCalled();
    });

    test('a text-only paste is not this guard’s', () => {
      const event = paste(document.body, [], 'just some text');

      expect(event.defaultPrevented).toBe(false);
      expect(held).toEqual([]);
    });

    test('images beside real text are left to the text path', () => {
      const event = paste(document.body, [png], 'Name\tCity');

      expect(event.defaultPrevented).toBe(false);
      expect(held).toEqual([]);
    });

    test('an image with no text of its own is held for the unsupported-image flow', () => {
      paste(document.body, [png], '');

      expect(held).toHaveLength(1);
      expect(held[0].files).toEqual([png]);
    });

    test('files plus text the text path did not take: files held, text put back as it was', () => {
      const event = paste(document.body, [csv], 'short');

      expect(event.defaultPrevented).toBe(true);
      expect(held).toHaveLength(1);
      expect(execCommand).toHaveBeenCalledWith('insertText', false, 'short');
    });

    test('files plus text the text path already took: files held, text not inserted twice', () => {
      const taken = (event: Event): void => event.preventDefault();
      // Registered before the interceptor's listener would be, as the paste interceptor is.
      interceptor.stop();
      window.addEventListener('paste', taken, true);
      interceptor.start();

      paste(document.body, [csv], 'A long note that the text review is handling.');

      expect(held).toHaveLength(1);
      expect(execCommand).not.toHaveBeenCalled();
      window.removeEventListener('paste', taken, true);
    });
  });

  describe('re-injection', () => {
    const heldFrom = (
      sourceInput: HTMLInputElement | null,
      entry: HeldUpload['entry'] = 'input',
      binding: Partial<Pick<HeldUpload, 'originUrl' | 'originComposer' | 'targetInputAtHold'>> = {},
    ): HeldUpload => ({
      files: [csv],
      entry,
      sourceInput,
      eventTarget: sourceInput,
      containsDirectory: false,
      originUrl: here(),
      originComposer: null,
      targetInputAtHold: entry === 'input' ? sourceInput : null,
      ...binding,
    });
    const sanitized = new File(['name\n[PERSON_1]\n'], 'contacts.csv', { type: 'text/csv' });

    test('goes back through the input the files came from, as input then change', () => {
      const input = fileInput();
      document.body.append(input);

      const result = interceptor.reinject(heldFrom(input), [sanitized]);

      expect(result).toEqual({ status: 'dispatched', input });
      expect(input.files).toEqual([sanitized]);
      expect(pageListener.mock.calls.map(([event]) => (event as Event).type)).toEqual(['input', 'change']);
    });

    test('does not hold its own re-injection, and the flag is down afterwards', () => {
      const input = fileInput();
      document.body.append(input);
      let duringDispatch = false;
      pageListener.mockImplementation(() => {
        duringDispatch = isReinjecting();
      });

      interceptor.reinject(heldFrom(input), [sanitized]);

      expect(held).toEqual([]);
      expect(input.files).toEqual([sanitized]);
      expect(duringDispatch).toBe(true);
      expect(isReinjecting()).toBe(false);
    });

    test('attempts exactly one route', () => {
      const first = fileInput();
      const second = fileInput();
      document.body.append(first, second);

      interceptor.reinject(heldFrom(first), [sanitized]);

      expect(first.files).toEqual([sanitized]);
      expect(second.files).toEqual([]);
      expect(pageListener).toHaveBeenCalledTimes(2);
    });

    test('uses the adapter hint for a drop when the source is gone', () => {
      const other = fileInput();
      const hinted = fileInput();
      document.body.append(other, hinted);
      hint = hinted;

      const result = interceptor.reinject(heldFrom(null, 'drop'), [sanitized]);

      expect(result).toEqual({ status: 'dispatched', input: hinted });
      expect(other.files).toEqual([]);
    });

    describe('a destination that changed while the files were held', () => {
      const changed = { status: 'failed', reason: 'destination-changed' };

      test('a picker selection never falls back to another input when its own is gone', () => {
        const gone = fileInput();
        const only = fileInput();
        document.body.append(only);

        const result = interceptor.reinject(heldFrom(gone), [sanitized]);

        expect(result).toEqual(changed);
        expect(gone.files).toEqual([]);
        expect(only.files).toEqual([]);
        expect(pageListener).not.toHaveBeenCalled();
      });

      test('a picker selection is not handed to an input that has been disabled', () => {
        const input = fileInput();
        document.body.append(input);
        const upload = heldFrom(input);
        input.disabled = true;

        expect(interceptor.reinject(upload, [sanitized])).toEqual(changed);
        expect(input.files).toEqual([]);
      });

      test('a new chat reached by history.pushState gets nothing, even with the same input on the page', () => {
        const input = fileInput();
        document.body.append(input);
        window.history.pushState(null, '', '/c/first');
        const upload = heldFrom(input);

        window.history.pushState(null, '', '/c/second');

        expect(interceptor.reinject(upload, [sanitized])).toEqual(changed);
        expect(input.files).toEqual([]);
        expect(pageListener).not.toHaveBeenCalled();
      });

      test('a query string that changed counts; a fragment does not', () => {
        const input = fileInput();
        document.body.append(input);
        window.history.pushState(null, '', '/c/first?model=x');
        const upload = heldFrom(input);

        window.history.pushState(null, '', '/c/first?model=x#latest');
        expect(interceptor.resolveInput(upload, [sanitized])).toEqual({ status: 'dispatched', input });

        window.history.pushState(null, '', '/c/first?model=y');
        expect(interceptor.resolveInput(upload, [sanitized])).toEqual(changed);
      });

      test('a message box that left the page', () => {
        const box = document.createElement('textarea');
        const input = fileInput();
        document.body.append(box, input);
        composer = box;
        const upload = heldFrom(input, 'input', { originComposer: box });

        box.remove();
        composer = null;

        expect(interceptor.reinject(upload, [sanitized])).toEqual(changed);
        expect(input.files).toEqual([]);
      });

      test('a message box that was replaced by another', () => {
        const box = document.createElement('textarea');
        const other = document.createElement('textarea');
        const input = fileInput();
        document.body.append(box, other, input);
        const upload = heldFrom(null, 'drop', { originComposer: box, targetInputAtHold: input });

        composer = other;

        expect(interceptor.reinject(upload, [sanitized])).toEqual(changed);
        expect(input.files).toEqual([]);
      });

      test('a drop whose file input at hold time is gone does not go to the new chat’s input', () => {
        const atHold = fileInput();
        const newChat = fileInput();
        document.body.append(newChat);
        hint = newChat;

        const result = interceptor.reinject(heldFrom(null, 'drop', { targetInputAtHold: atHold }), [sanitized]);

        expect(result).toEqual(changed);
        expect(newChat.files).toEqual([]);
        expect(pageListener).not.toHaveBeenCalled();
      });

      test('a drop goes back through the input recorded at hold time, whatever has appeared since', () => {
        const atHold = fileInput();
        const later = fileInput();
        document.body.append(atHold, later);

        const result = interceptor.reinject(heldFrom(null, 'drop', { targetInputAtHold: atHold }), [sanitized]);

        expect(result).toEqual({ status: 'dispatched', input: atHold });
        expect(later.files).toEqual([]);
      });

      test('an unchanged destination still attaches', () => {
        const box = document.createElement('textarea');
        const input = fileInput();
        document.body.append(box, input);
        composer = box;
        window.history.pushState(null, '', '/c/first');

        const result = interceptor.reinject(heldFrom(input, 'input', { originComposer: box }), [sanitized]);

        expect(result).toEqual({ status: 'dispatched', input });
        expect(input.files).toEqual([sanitized]);
      });
    });

    test('falls back to the only input whose accept admits the file', () => {
      const images = fileInput({ accept: 'image/*' });
      const documents = fileInput({ accept: '.csv,.json' });
      document.body.append(images, documents);

      const result = interceptor.reinject(heldFrom(null, 'drop'), [sanitized]);

      expect(result).toEqual({ status: 'dispatched', input: documents });
    });

    test('several candidates and no hint is a failure, not a guess', () => {
      const first = fileInput();
      const second = fileInput();
      document.body.append(first, second);

      const result = interceptor.reinject(heldFrom(null, 'drop'), [sanitized]);

      expect(result).toEqual({ status: 'failed', reason: 'ambiguous' });
      expect(first.files).toEqual([]);
      expect(second.files).toEqual([]);
      expect(pageListener).not.toHaveBeenCalled();
    });

    test('no input at all is a failure', () => {
      expect(interceptor.reinject(heldFrom(null, 'paste'), [sanitized])).toEqual({
        status: 'failed',
        reason: 'no-input',
      });
    });

    test('an input that will not take the files is a failure, and nothing is dispatched', () => {
      const input = fileInput();
      document.body.append(input);
      const refusing = new FileUploadInterceptor({
        adapter: {},
        isActive: () => true,
        onHeld: () => undefined,
        assignFiles: () => false,
      });

      expect(refusing.reinject(heldFrom(input), [sanitized])).toEqual({
        status: 'failed',
        reason: 'assign-failed',
      });
      expect(pageListener).not.toHaveBeenCalled();
    });
  });

  describe('a page with more than one place that takes files', () => {
    const sanitized = new File(['name\n[PERSON_1]\n'], 'contacts.csv', { type: 'text/csv' });
    const CHAT_IN_MAIN = '<main><div id="messages">Earlier messages</div><form><textarea></textarea><input id="chat-file" type="file"></form></main>';
    const CHAT_IN_DIV = '<div class="chat"><div id="messages">Earlier messages</div><textarea></textarea><input id="chat-file" type="file"></div>';

    /** Build the page, and give its file inputs a `files` that can be set. */
    function page(html: string): void {
      document.body.innerHTML = html;
      for (const input of Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]'))) {
        let files: File[] = [];
        Object.defineProperty(input, 'files', {
          configurable: true,
          get: () => files,
          set: (next: File[]) => {
            files = next;
          },
        });
      }
      composer = document.querySelector('textarea');
    }

    const el = <T extends HTMLElement = HTMLElement>(selector: string): T => document.querySelector(selector) as T;
    const input = (id: string): HTMLInputElement => el<HTMLInputElement>(`#${id}`);

    /** Drop a file on `selector`, as the user does, and return what was held. */
    function dropOn(selector: string): HeldUpload {
      const event = new Event('drop', { bubbles: true, cancelable: true, composed: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: { types: ['Files'], files: [csv], items: [{ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false }) }] },
      });
      el(selector).dispatchEvent(event);
      expect(held).toHaveLength(1);
      return held[0];
    }

    describe('a file pane with its own input', () => {
      test.each([
        ['an <aside> beside the chat', `${CHAT_IN_MAIN}<aside><div id="pane-zone">Project files</div><input id="pane-file" type="file"></aside>`],
        ['a sibling <div> beside the chat', `${CHAT_IN_MAIN}<div class="pane"><div id="pane-zone">Project files</div><input id="pane-file" type="file"></div>`],
        ['a sibling <div> beside a chat that is itself a <div>', `${CHAT_IN_DIV}<div class="pane"><div id="pane-zone">Project files</div><input id="pane-file" type="file"></div>`],
        ['a dialog over the chat', `${CHAT_IN_MAIN}<div role="dialog" aria-modal="true"><div id="pane-zone">Add knowledge</div><input id="pane-file" type="file"></div>`],
        ['a pane nested deep inside an <aside>', `${CHAT_IN_MAIN}<aside><section><div><div id="pane-zone">Files</div></div><input id="pane-file" type="file"></section></aside>`],
      ])('%s: the file goes back to the pane, never to the chat', (_name, html) => {
        page(html);
        // The adapter's hint names the chat's input. It must not win here.
        hint = input('chat-file');

        const upload = dropOn('#pane-zone');
        expect(upload.targetInputAtHold).toBe(input('pane-file'));

        const result = interceptor.reinject(upload, [sanitized]);

        expect(result).toEqual({ status: 'dispatched', input: input('pane-file') });
        expect(input('pane-file').files).toEqual([sanitized]);
        expect(input('chat-file').files).toEqual([]);
      });
    });

    describe('a file pane with no input of its own', () => {
      test.each([
        ['an <aside>', `${CHAT_IN_MAIN}<aside><div id="pane-zone">Project files</div></aside>`],
        ['a <nav> sidebar', `${CHAT_IN_MAIN}<nav><div id="pane-zone">Chats</div></nav>`],
        ['a <dialog>', `${CHAT_IN_MAIN}<dialog open><div id="pane-zone">Add knowledge</div></dialog>`],
        ['an element with role="dialog"', `${CHAT_IN_MAIN}<div role="dialog"><div id="pane-zone">Add knowledge</div></div>`],
        ['a separate <form>', `${CHAT_IN_MAIN}<form class="settings"><div id="pane-zone">Settings</div></form>`],
        ['a sibling <div> beside a chat in <main>', `${CHAT_IN_MAIN}<div class="pane"><div id="pane-zone">Project files</div></div>`],
        ['a sibling <div> beside a chat that is itself a <div>', `${CHAT_IN_DIV}<div class="pane"><div id="pane-zone">Project files</div></div>`],
      ])('%s: nothing is attached — not to the chat either — so the copy can be offered', (_name, html) => {
        page(html);
        hint = input('chat-file');

        const upload = dropOn('#pane-zone');
        expect(upload.targetInputAtHold).toBeNull();

        const result = interceptor.reinject(upload, [sanitized]);

        expect(result).toEqual({ status: 'failed', reason: 'no-input' });
        expect(input('chat-file').files).toEqual([]);
        expect(pageListener).not.toHaveBeenCalled();
      });

      test('the same without a hint from the adapter', () => {
        page(`${CHAT_IN_DIV}<div class="pane"><div id="pane-zone">Project files</div></div>`);

        const upload = dropOn('#pane-zone');

        expect(interceptor.reinject(upload, [sanitized])).toEqual({ status: 'failed', reason: 'no-input' });
        expect(input('chat-file').files).toEqual([]);
      });
    });

    describe('the chat itself', () => {
      test.each([
        ['the message box', CHAT_IN_MAIN, 'textarea'],
        ['the message area above it', CHAT_IN_MAIN, '#messages'],
        ['the chat’s <main>', CHAT_IN_MAIN, 'main'],
        ['the message box of a chat that is a <div>', CHAT_IN_DIV, 'textarea'],
        ['the message area of a chat that is a <div>', CHAT_IN_DIV, '#messages'],
      ])('a drop on %s still goes to the chat’s input', (_name, chat, target) => {
        page(`${chat}<aside><div id="pane-zone">Project files</div><input id="pane-file" type="file"></aside>`);

        const upload = dropOn(target);
        expect(upload.targetInputAtHold).toBe(input('chat-file'));

        expect(interceptor.reinject(upload, [sanitized])).toEqual({ status: 'dispatched', input: input('chat-file') });
        expect(input('chat-file').files).toEqual([sanitized]);
        expect(input('pane-file').files).toEqual([]);
      });

      test('with two inputs in the chat, the adapter’s hint picks one for a drop in the chat', () => {
        page('<main><form><textarea></textarea><input id="chat-file" type="file"><input id="image-file" type="file"></form></main>');
        hint = input('chat-file');

        const upload = dropOn('textarea');

        expect(interceptor.reinject(upload, [sanitized])).toEqual({ status: 'dispatched', input: input('chat-file') });
        expect(input('image-file').files).toEqual([]);
      });

      test('but not for a drop outside it', () => {
        page('<div class="chat"><textarea></textarea><input id="chat-file" type="file"><input id="image-file" type="file"></div><div class="pane"><div id="pane-zone"></div></div>');
        hint = input('chat-file');

        const upload = dropOn('#pane-zone');

        expect(interceptor.reinject(upload, [sanitized])).toEqual({ status: 'failed', reason: 'ambiguous' });
        expect(input('chat-file').files).toEqual([]);
        expect(input('image-file').files).toEqual([]);
      });
    });

    test('a label names its input, whatever else is on the page', () => {
      page(`${CHAT_IN_MAIN}<div class="pane"><label id="pane-zone" for="pane-file">Add files</label><input id="pane-file" type="file"><input id="other-file" type="file"></div>`);

      const upload = dropOn('#pane-zone');

      expect(interceptor.reinject(upload, [sanitized])).toEqual({ status: 'dispatched', input: input('pane-file') });
      expect(input('other-file').files).toEqual([]);
      expect(input('chat-file').files).toEqual([]);
    });

    test('two inputs in the pane and nothing to tell them apart is a failure, not the chat', () => {
      page(`${CHAT_IN_MAIN}<aside><div id="pane-zone"></div><input id="pane-file" type="file"><input id="other-file" type="file"></aside>`);
      hint = input('chat-file');

      const upload = dropOn('#pane-zone');

      expect(interceptor.reinject(upload, [sanitized])).toEqual({ status: 'failed', reason: 'ambiguous' });
      expect(input('chat-file').files).toEqual([]);
    });

    test('an input the pane has but that does not admit the file is not a reason to use the chat’s', () => {
      page(`${CHAT_IN_MAIN}<aside><div id="pane-zone"></div><input id="pane-file" type="file" accept="image/*"></aside>`);
      hint = input('chat-file');

      const upload = dropOn('#pane-zone');

      expect(interceptor.reinject(upload, [sanitized])).toEqual({ status: 'failed', reason: 'no-input' });
      expect(input('chat-file').files).toEqual([]);
    });

    test('a paste on the page as a whole still goes by the hint', () => {
      page(`${CHAT_IN_MAIN}<aside><input id="pane-file" type="file"></aside>`);
      hint = input('chat-file');
      const event = new Event('paste', { bubbles: true, cancelable: true, composed: true });
      Object.defineProperty(event, 'clipboardData', { value: { files: [csv], getData: () => '' } });
      document.body.dispatchEvent(event);

      expect(held[0].targetInputAtHold).toBe(input('chat-file'));
      expect(interceptor.reinject(held[0], [sanitized])).toEqual({ status: 'dispatched', input: input('chat-file') });
    });

    test('a paste into the pane goes to the pane', () => {
      page(`${CHAT_IN_MAIN}<aside><div id="pane-zone" tabindex="0"></div><input id="pane-file" type="file"></aside>`);
      hint = input('chat-file');
      const event = new Event('paste', { bubbles: true, cancelable: true, composed: true });
      Object.defineProperty(event, 'clipboardData', { value: { files: [csv], getData: () => '' } });
      el('#pane-zone').dispatchEvent(event);

      expect(interceptor.reinject(held[0], [sanitized])).toEqual({ status: 'dispatched', input: input('pane-file') });
      expect(input('chat-file').files).toEqual([]);
    });
  });

  describe('a site that takes files back by paste (Gemini)', () => {
    const sanitized = new File(['name\n[PERSON_1]\n'], 'contacts.csv', { type: 'text/csv' });
    let pasted: Array<{ at: HTMLElement; files: File[] }>;
    let pasteWorks: boolean;
    let pasting: FileUploadInterceptor;
    let assigned: Array<{ input: HTMLInputElement; files: File[] }>;

    beforeEach(() => {
      assigned = [];
      // The default interceptor would hold the same drops; only this one listens.
      interceptor.stop();
      pasted = [];
      pasteWorks = true;
      pasting = new FileUploadInterceptor({
        adapter: { getFileInput: () => hint, getInputElement: () => composer, fileHandBack: 'paste' },
        isActive: () => active,
        onHeld: (upload) => held.push(upload),
        assignFiles: (input, files) => {
          assigned.push({ input, files: [...files] });
          return true;
        },
        pasteFiles: (at, files) => {
          if (!pasteWorks) return false;
          pasted.push({ at, files: [...files] });
          // What the real one does: a paste with the files, at the message box.
          const event = new Event('paste', { bubbles: true, cancelable: true, composed: true });
          Object.defineProperty(event, 'clipboardData', { value: { files, getData: () => '' } });
          at.dispatchEvent(event);
          return true;
        },
      });
      pasting.start();
    });

    afterEach(() => pasting.stop());

    function geminiPage(inputs: string): void {
      document.body.innerHTML = `<main><div class="text-input-field"><div id="box" contenteditable="true"></div>${inputs}</div></main><aside><div id="pane-zone">Files</div></aside>`;
      composer = document.getElementById('box');
    }

    function dropOn(selector: string): HeldUpload {
      const event = new Event('drop', { bubbles: true, cancelable: true, composed: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: { types: ['Files'], files: [csv], items: [{ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false }) }] },
      });
      document.querySelector(selector)!.dispatchEvent(event);
      return held[held.length - 1];
    }

    test('no file input on the page: the file is pasted into the message box', () => {
      geminiPage('');
      const upload = dropOn('#box');

      const result = pasting.reinject(upload, [sanitized]);

      expect(result).toEqual({ status: 'pasted', composer });
      expect(pasted).toEqual([{ at: composer, files: [sanitized] }]);
      // The guard's own paste listener lets the hand-back through.
      expect(held).toHaveLength(1);
    });

    test('several alike inputs (after the "+" menu was opened): pasted, and no input is guessed at', () => {
      geminiPage('<input id="a" type="file" accept=".txt,.csv"><input id="b" type="file" accept=".txt,.csv">');
      const upload = dropOn('#box');

      expect(pasting.reinject(upload, [sanitized])).toEqual({ status: 'pasted', composer });
      expect(assigned).toEqual([]);
    });

    test('even with one input that would take the file, the paste is the one route tried', () => {
      geminiPage('<input id="only" type="file" accept=".txt,.csv">');
      const upload = dropOn('#box');

      expect(pasting.reinject(upload, [sanitized])).toEqual({ status: 'pasted', composer });
      expect(assigned).toEqual([]);
      expect(pasted).toHaveLength(1);
    });

    test('a file chosen in the picker still goes back through its own input', () => {
      geminiPage('<input id="picker" type="file">');
      const picker = document.getElementById('picker') as HTMLInputElement;
      const upload: HeldUpload = {
        files: [csv], entry: 'input', sourceInput: picker, eventTarget: picker, containsDirectory: false,
        originUrl: here(), originComposer: composer, targetInputAtHold: picker,
      };

      expect(pasting.reinject(upload, [sanitized])).toEqual({ status: 'dispatched', input: picker });
      expect(pasted).toEqual([]);
    });

    test('a file pasted into the box goes back the same way', () => {
      geminiPage('');
      const event = new Event('paste', { bubbles: true, cancelable: true, composed: true });
      Object.defineProperty(event, 'clipboardData', { value: { files: [csv], getData: () => '' } });
      composer!.dispatchEvent(event);
      expect(held).toHaveLength(1);

      expect(pasting.reinject(held[0], [sanitized])).toEqual({ status: 'pasted', composer });
    });

    test('a file dropped on a pane beside the chat is never pasted into the chat', () => {
      geminiPage('');
      const upload = dropOn('#pane-zone');

      expect(pasting.reinject(upload, [sanitized])).toEqual({ status: 'failed', reason: 'no-input' });
      expect(pasted).toEqual([]);
    });

    test('a chat that changed meanwhile: nothing is pasted', () => {
      geminiPage('');
      const upload = dropOn('#box');
      window.history.pushState(null, '', '/app/another-chat');

      expect(pasting.reinject(upload, [sanitized])).toEqual({ status: 'failed', reason: 'destination-changed' });
      expect(pasted).toEqual([]);
    });

    test('a paste the page would not take is a failure, not a success', () => {
      geminiPage('');
      pasteWorks = false;
      const upload = dropOn('#box');

      expect(pasting.reinject(upload, [sanitized])).toEqual({ status: 'failed', reason: 'assign-failed' });
    });

    test('a file chosen in the picker is never pasted', () => {
      geminiPage('<input id="picker" type="file">');
      const picker = document.getElementById('picker') as HTMLInputElement;
      const upload: HeldUpload = {
        files: [csv], entry: 'input', sourceInput: picker, eventTarget: picker, containsDirectory: false,
        originUrl: here(), originComposer: composer, targetInputAtHold: picker,
      };
      picker.remove();

      expect(pasting.reinject(upload, [sanitized])).toEqual({ status: 'failed', reason: 'destination-changed' });
      expect(pasted).toEqual([]);
    });
  });

  describe('confirmation', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    test('is confirmed when the file name appears on the page', async () => {
      const confirmation = interceptor.confirmAttached(['contacts.csv'], 2500, 250);
      jest.advanceTimersByTime(500);
      document.body.append(Object.assign(document.createElement('span'), { textContent: 'contacts.csv · 1 KB' }));
      jest.advanceTimersByTime(250);

      await expect(confirmation).resolves.toBe(true);
    });

    test('is not confirmed when the name never appears, and nothing is retried', async () => {
      const input = fileInput();
      document.body.append(input);
      const confirmation = interceptor.confirmAttached(['contacts.csv'], 2500, 250);
      jest.advanceTimersByTime(3000);

      await expect(confirmation).resolves.toBe(false);
      expect(pageListener).not.toHaveBeenCalled();
    });

    test('a name shown without its extension counts, as Gemini shows it', async () => {
      document.body.append(Object.assign(document.createElement('span'), { textContent: 'CSV contacts' }));
      const confirmation = interceptor.confirmAttached(['contacts.csv'], 500, 250);
      jest.advanceTimersByTime(1000);

      await expect(confirmation).resolves.toBe(true);
    });

    test('this extension’s own surfaces do not count as evidence', async () => {
      document.body.append(
        Object.assign(document.createElement('div'), { id: 'pg-indicator', textContent: 'Scanning contacts.csv' }),
      );
      const confirmation = interceptor.confirmAttached(['contacts.csv'], 500, 250);
      jest.advanceTimersByTime(1000);

      await expect(confirmation).resolves.toBe(false);
    });
  });

  describe('ending the page’s drag after a held drop', () => {
    const csvFile = new File(['a'], 'a.csv', { type: 'text/csv' });

    function dragEvent(type: string, target: EventTarget, files: File[] = []): void {
      const event = new Event(type, { bubbles: true, cancelable: true, composed: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: { types: ['Files'], files, items: files.map(() => ({ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false }) })) },
      });
      target.dispatchEvent(event);
    }

    /** What a page that counts enters against leaves sees. */
    function countingPage(): { depth: () => number; stop: () => void } {
      let depth = 0;
      const enter = (): void => void (depth += 1);
      const leave = (): void => void (depth -= 1);
      document.addEventListener('dragenter', enter);
      document.addEventListener('dragleave', leave);
      return {
        depth: () => depth,
        stop: () => {
          document.removeEventListener('dragenter', enter);
          document.removeEventListener('dragleave', leave);
        },
      };
    }

    test('the page is sent exactly the leaves it is owed, even for an element removed mid-drag', () => {
      const page = countingPage();
      const zone = document.createElement('div');
      const vanishing = document.createElement('div');
      const overlay = document.createElement('div');
      document.body.append(zone, vanishing, overlay);

      dragEvent('dragenter', zone);
      dragEvent('dragenter', vanishing);
      dragEvent('dragleave', zone);
      vanishing.remove(); // its leave never comes
      dragEvent('dragenter', overlay);
      dragEvent('drop', overlay, [csvFile]);

      expect(held).toHaveLength(1);
      expect(page.depth()).toBe(2);

      interceptor.endPageDrag(held[0].eventTarget);

      expect(page.depth()).toBe(0);
      // Asked again, nothing more is owed.
      interceptor.endPageDrag(held[0].eventTarget);
      expect(page.depth()).toBe(0);
      page.stop();
    });

    test('a drop that is not held clears the count, and the next drag starts from zero', () => {
      const page = countingPage();
      const zone = document.createElement('div');
      document.body.append(zone);

      dragEvent('dragenter', zone);
      dragEvent('drop', zone, []); // text-less, file-less: left to the page
      dragEvent('dragenter', zone);
      dragEvent('drop', zone, [csvFile]);
      interceptor.endPageDrag(held[0].eventTarget);

      expect(page.depth()).toBe(1); // the first drag was the page's own to end
      page.stop();
    });

    test('with no tracked enter (the drag began before the guard), one leave on the drop target', () => {
      const zone = document.createElement('div');
      document.body.append(zone);
      const onZone = jest.fn();
      zone.addEventListener('dragleave', onZone);

      dragEvent('drop', zone, [csvFile]);
      interceptor.endPageDrag(held[0].eventTarget);
      interceptor.endPageDrag(held[0].eventTarget);

      expect(onZone).toHaveBeenCalledTimes(1);
    });

    test('nothing is sent when no drop was held', () => {
      const zone = document.createElement('div');
      document.body.append(zone);
      const onZone = jest.fn();
      zone.addEventListener('dragleave', onZone);

      interceptor.endPageDrag(zone);

      expect(onZone).not.toHaveBeenCalled();
    });

    test('a drop zone inside an open shadow root is sent its leave, not only the host', () => {
      const host = document.createElement('div');
      document.body.append(host);
      const root = host.attachShadow({ mode: 'open' });
      const zone = document.createElement('div');
      root.append(zone);

      // A page that draws its drop zone from listeners inside the root.
      let depth = 0;
      zone.addEventListener('dragenter', () => void (depth += 1));
      zone.addEventListener('dragleave', () => void (depth -= 1));

      dragEvent('dragenter', zone);
      dragEvent('drop', zone, [csvFile]);

      expect(held).toHaveLength(1);
      expect(depth).toBe(1);

      interceptor.endPageDrag(held[0].eventTarget);

      expect(depth).toBe(0);
    });

    test('an enter and its leave inside a shadow root cancel out', () => {
      const page = countingPage();
      const host = document.createElement('div');
      document.body.append(host);
      const root = host.attachShadow({ mode: 'open' });
      const first = document.createElement('div');
      const second = document.createElement('div');
      root.append(first, second);

      // Both have the host as `target` seen from the window; only the
      // composed path tells them apart.
      dragEvent('dragenter', first);
      dragEvent('dragenter', second);
      dragEvent('dragleave', first);
      dragEvent('drop', second, [csvFile]);
      const onFirst = jest.fn();
      const onSecond = jest.fn();
      first.addEventListener('dragleave', onFirst);
      second.addEventListener('dragleave', onSecond);

      interceptor.endPageDrag(held[0].eventTarget);

      expect(onFirst).not.toHaveBeenCalled();
      expect(onSecond).toHaveBeenCalledTimes(1);
      expect(page.depth()).toBe(0);
      page.stop();
    });

    test('the leaves are not themselves counted as part of a drag', () => {
      const page = countingPage();
      const zone = document.createElement('div');
      document.body.append(zone);

      dragEvent('dragenter', zone);
      dragEvent('drop', zone, [csvFile]);
      interceptor.endPageDrag(held[0].eventTarget);
      dragEvent('dragenter', zone);
      dragEvent('drop', zone, [csvFile]);
      interceptor.endPageDrag(held[1].eventTarget);

      expect(page.depth()).toBe(0);
      page.stop();
    });
  });
});

describe('acceptAdmits', () => {
  const file = { name: 'Contacts.CSV', type: 'text/csv' };

  test('an empty accept admits anything', () => {
    expect(acceptAdmits('', file)).toBe(true);
    expect(acceptAdmits(' , ', file)).toBe(true);
  });

  test('matches extensions, exact types and type wildcards', () => {
    expect(acceptAdmits('.csv', file)).toBe(true);
    expect(acceptAdmits('.pdf, .CSV', file)).toBe(true);
    expect(acceptAdmits('text/csv', file)).toBe(true);
    expect(acceptAdmits('text/*', file)).toBe(true);
    expect(acceptAdmits('image/*,.pdf', file)).toBe(false);
    expect(acceptAdmits('image/*', { name: 'shot', type: 'image/png' })).toBe(true);
  });
});
