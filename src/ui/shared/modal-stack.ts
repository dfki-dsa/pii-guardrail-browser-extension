/**
 * Privacy Guardrail — which of the extension's dialogs is on top
 *
 * Every modal surface listens for keys on the document, because focus cannot
 * be relied on to be inside it. When two are on the page at once, each has to
 * know whether a key is its to act on. The rule is the one the user sees: the
 * dialog mounted last is drawn over the others, and the keyboard is its.
 */

/** The extension's modal surfaces, by the id of their shadow host. */
export const MODAL_HOSTS = [
  '#pg-review-overlay-host',
  '#pg-file-review-host',
  '#pg-file-guard-dialog-host',
  '#pg-cancel-decision-dialog-host',
  '#pg-critical-local-ai-modal-host',
].join(', ');

/**
 * Whether another of the extension's dialogs comes after `host` in the
 * document, and so is displayed on top of it. A dialog that is covered leaves
 * Escape, Enter and Tab alone — without stopping them, so that they reach the
 * dialog that is on top.
 *
 * A host that is not in the document is not covered by anything; whether it
 * should act at all is its own question.
 */
/**
 * Call `onRemoved` once if the page takes `host` out of the document — a site
 * that re-renders its body, or a script that clears nodes it does not know.
 * A dialog removed that way can never be answered, and one left waiting holds
 * the modal turn, and every upload and paste review queued behind it, for good.
 *
 * Only the document element and the body are watched, not the whole tree:
 * the extension's hosts are children of the body, so their removal is a
 * change to one of the two. Returns the function that stops watching; call it
 * before removing the host yourself.
 */
export function onRemovedFromPage(host: Element, onRemoved: () => void): () => void {
  const observer = new MutationObserver(() => {
    if (host.isConnected) return;
    observer.disconnect();
    onRemoved();
  });
  observer.observe(document.documentElement, { childList: true });
  if (document.body) observer.observe(document.body, { childList: true });
  return () => observer.disconnect();
}

export function isCoveredByLaterModal(host: Element): boolean {
  if (!host.isConnected) return false;
  for (const other of Array.from(document.querySelectorAll(MODAL_HOSTS))) {
    if (other === host) continue;
    if (host.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING) return true;
  }
  return false;
}
