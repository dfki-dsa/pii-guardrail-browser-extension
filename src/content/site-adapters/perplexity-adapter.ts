import type { SiteAdapter } from './adapter-interface';
import { fileInputNear, insertTextCompat } from './adapter-interface';

/**
 * Perplexity, on www.perplexity.ai.
 *
 * Selectors seen on the live page (December 2026, signed out). Where attached
 * files are shown is not checked yet (uploading needs an account), so there
 * is no getComposerBox.
 */
export class PerplexityAdapter implements SiteAdapter {
  readonly name = 'Perplexity';

  getInputElement(): HTMLElement | null {
    // A Lexical editor; there is no form around it.
    return (
      document.querySelector<HTMLElement>(
        '[contenteditable="true"][data-lexical-editor="true"][role="textbox"]'
      ) ||
      document.querySelector<HTMLElement>('[contenteditable="true"][role="textbox"]')
    );
  }

  getResponseElements(): HTMLElement[] {
    // The user's own bubble also holds a `data-renderer="lm"` block, but
    // without `.prose`; the bubble check keeps it out should that change.
    return Array.from(
      document.querySelectorAll<HTMLElement>('.prose[data-renderer="lm"]')
    ).filter((el) => !el.closest('[data-message-bubble]'));
  }

  getUserMessageElements(): HTMLElement[] {
    return Array.from(
      document.querySelectorAll<HTMLElement>('[data-message-bubble]')
    );
  }

  insertText(element: HTMLElement, text: string): void {
    insertTextCompat(element, text);
  }

  getFileInput(): HTMLInputElement | null {
    // The only file input sits well above the composer, outside its frame.
    return fileInputNear(this.getInputElement());
  }

  observeResponses(callback: (element: HTMLElement) => void): MutationObserver {
    const container = document.querySelector('main') || document.body;
    const seen = new WeakSet<HTMLElement>();

    const observer = new MutationObserver(() => {
      for (const el of this.getResponseElements()) {
        if (!seen.has(el)) {
          seen.add(el);
          callback(el);
        }
      }
    });

    observer.observe(container, { childList: true, subtree: true });
    return observer;
  }
}
