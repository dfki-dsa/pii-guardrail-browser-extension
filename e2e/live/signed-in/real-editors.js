/**
 * Runs in the local page copies: turns the copied message box into a working
 * one, with the editor library the real site uses. The element and its
 * attributes stay, so the site adapters find it as they do on the site.
 *
 * What this adds over a plain contenteditable is the editors' own handling of
 * inserted text: ProseMirror reads it back out of the page, Lexical takes it
 * over and redraws a moment later.
 */
import { baseKeymap } from 'prosemirror-commands';
import { keymap } from 'prosemirror-keymap';
import { Schema } from 'prosemirror-model';
import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { createEditor } from 'lexical';
import { registerPlainText } from '@lexical/plain-text';
import { registerRichText } from '@lexical/rich-text';

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'text*', parseDOM: [{ tag: 'p' }], toDOM: () => ['p', 0] },
    text: {},
  },
});

const lexicalBox = document.querySelector('[data-lexical-editor="true"]');
const proseMirrorBox = document.querySelector('.ProseMirror[contenteditable="true"]');

if (lexicalBox) {
  const editor = createEditor({ namespace: 'local-copy', onError: (error) => { throw error; } });
  editor.setRootElement(lexicalBox);
  if (window.pgLexicalMode === 'plain') registerPlainText(editor);
  else registerRichText(editor);
  window.pgRealEditor = 'lexical';
} else if (proseMirrorBox) {
  new EditorView({ mount: proseMirrorBox }, {
    state: EditorState.create({ schema, plugins: [keymap(baseKeymap)] }),
  });
  window.pgRealEditor = 'prosemirror';
}
