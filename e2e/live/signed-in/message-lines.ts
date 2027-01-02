/**
 * The lines a message box shows, blank ones included.
 *
 * Read from the page's structure and not from `innerText`: that reports one
 * blank line as two, three or five line breaks depending on the editor, and a
 * new paragraph without a blank line as one or two. In the structure they
 * differ: an editor writes a blank line as a block holding only a `<br>`, or
 * as two `<br>` in a row.
 *
 * Runs inside the page, so it must not use anything from outside itself.
 */
export function messageLines(root: Element): string[] {
  const tidy = (line: string): string => line.replace(/[\u200B\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
  if (root.tagName === 'TEXTAREA' || root.tagName === 'INPUT') {
    return (root as HTMLTextAreaElement).value.split('\n').map(tidy);
  }

  const BLOCK = /^(?:P|DIV|LI|UL|OL|PRE|BLOCKQUOTE|H[1-6])$/;
  const lines: string[] = [];
  let line: string | null = null;
  // A <br> starts a new line only if something follows it in its block. The
  // last one in a block is there to give an empty line its height.
  let breakPending = false;

  const endLine = (): void => {
    if (line !== null) lines.push(line);
    line = null;
    breakPending = false;
  };
  const continueLine = (): void => {
    if (breakPending) endLine();
    line ??= '';
  };
  const visit = (node: Node): void => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) {
        const [first, ...rest] = (child as Text).data.split('\n');
        if (!first && rest.length === 0) continue;
        continueLine();
        line += first;
        for (const next of rest) {
          endLine();
          line = next;
        }
      } else if (child.nodeName === 'BR') {
        continueLine();
        breakPending = true;
      } else if (BLOCK.test(child.nodeName)) {
        endLine();
        visit(child);
        endLine();
      } else {
        visit(child);
      }
    }
  };
  visit(root);
  endLine();
  return lines.map(tidy);
}
