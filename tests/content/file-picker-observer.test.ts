/** @jest-environment jsdom */

export {};

/**
 * The main-world observer for file pickers the isolated world cannot hold.
 * It must never block the page's own picker, and must never carry file data.
 */
describe('main-world file picker observer', () => {
  let postMessage: jest.SpyInstance;
  let originalClick: jest.Mock;
  let showOpenFilePicker: jest.Mock;

  beforeAll(() => {
    // Stand-ins for the browser's own methods, installed before the script
    // patches them, so the test can see that the originals still run.
    originalClick = jest.fn();
    Object.defineProperty(HTMLInputElement.prototype, 'click', {
      value: originalClick,
      writable: true,
      configurable: true,
    });
    showOpenFilePicker = jest.fn(() => Promise.resolve(['handle']));
    (window as unknown as { showOpenFilePicker: unknown }).showOpenFilePicker = showOpenFilePicker;
    jest.spyOn(console, 'debug').mockImplementation(() => undefined);

    require('../../src/content/clipboard-interceptor-page');
  });

  beforeEach(() => {
    originalClick.mockClear();
    showOpenFilePicker.mockClear();
    postMessage = jest.spyOn(window, 'postMessage').mockImplementation(() => undefined);
  });

  afterEach(() => {
    postMessage.mockRestore();
    document.body.replaceChildren();
  });

  function fileInput(): HTMLInputElement {
    const input = document.createElement('input');
    input.type = 'file';
    return input;
  }

  const NOTIFICATION = { source: 'pg-file-picker-observe', kind: 'UNREVIEWABLE_FILE_PICKER' };

  test('reports click() on a file input that is not in the document, after the original ran', () => {
    const input = fileInput();

    input.click();

    expect(originalClick).toHaveBeenCalledTimes(1);
    expect(originalClick.mock.instances[0]).toBe(input);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith(NOTIFICATION, '*');
  });

  test('carries no file data: the message is exactly its two fields', () => {
    fileInput().click();

    expect(Object.keys(postMessage.mock.calls[0][0]).sort()).toEqual(['kind', 'source']);
  });

  test('says nothing for a file input the guard can hold: one that is in the document', () => {
    const input = fileInput();
    document.body.append(input);

    input.click();

    expect(originalClick).toHaveBeenCalledTimes(1);
    expect(postMessage).not.toHaveBeenCalled();
  });

  test('says nothing for click() on other inputs', () => {
    const text = document.createElement('input');
    text.type = 'text';

    text.click();

    expect(originalClick).toHaveBeenCalledTimes(1);
    expect(postMessage).not.toHaveBeenCalled();
  });

  test('reports showOpenFilePicker() and returns the original result untouched', async () => {
    const picker = (window as unknown as { showOpenFilePicker: (options?: unknown) => Promise<unknown> })
      .showOpenFilePicker;

    const result = picker({ multiple: true });

    expect(showOpenFilePicker).toHaveBeenCalledWith({ multiple: true });
    await expect(result).resolves.toEqual(['handle']);
    expect(postMessage).toHaveBeenCalledWith(NOTIFICATION, '*');
  });

  test('a failing notification never breaks the page’s picker', () => {
    postMessage.mockImplementation(() => {
      throw new Error('blocked');
    });

    expect(() => fileInput().click()).not.toThrow();
    expect(originalClick).toHaveBeenCalledTimes(1);
  });
});
