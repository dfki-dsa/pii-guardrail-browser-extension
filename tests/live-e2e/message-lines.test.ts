/** @jest-environment jsdom */

import { messageLines } from '../../e2e/live/signed-in/message-lines';

/** Markup as the editors were seen to write it, for 'Hello,\n\nwrite today.\nThanks'. */
const WANTED = ['Hello,', '', 'write today.', 'Thanks'];
const br = '<br class="ProseMirror-trailingBreak">';
const EDITORS: Array<[string, string]> = [
  ['ProseMirror', `<p>Hello,</p><p>${br}</p><p>write today.</p><p>Thanks</p>`],
  ['Lexical, rich text', '<p><span>Hello,</span></p><p><br></p><p><span>write today.</span></p><p><span>Thanks</span></p>'],
  ['Lexical, plain text', '<p><span>Hello,</span><br><br><span>write today.</span><br><span>Thanks</span></p>'],
  ['a plain contenteditable', 'Hello,<div><br></div><div>write today.</div><div>Thanks</div>'],
];

function read(html: string): string[] {
  const box = document.createElement('div');
  box.innerHTML = html;
  return messageLines(box);
}

describe('messageLines', () => {
  it.each(EDITORS)('reads blank lines and line breaks in %s', (_name, html) => {
    expect(read(html)).toEqual(WANTED);
  });

  it.each([
    ['separate paragraphs', '<p>Hello,</p><p>write today.</p><p>Thanks</p>'],
    ['one paragraph', '<p>Hello,<br>write today.<br>Thanks</p>'],
  ])('notices a lost blank line in %s', (_name, html) => {
    expect(read(html)).toEqual(['Hello,', 'write today.', 'Thanks']);
  });

  it('notices a doubled blank line', () => {
    expect(read('<p>Hello,</p><p><br></p><p><br></p><p>Thanks</p>')).toEqual(['Hello,', '', '', 'Thanks']);
  });

  it('does not take the filler at the end of a line for another line', () => {
    expect(read(`<p>Hello,${br}</p><p>Thanks</p>`)).toEqual(['Hello,', 'Thanks']);
  });

  it('reads a textarea as it is', () => {
    const box = document.createElement('textarea');
    box.value = 'Hello,\n\nwrite today.\nThanks';
    expect(messageLines(box)).toEqual(WANTED);
  });
});
