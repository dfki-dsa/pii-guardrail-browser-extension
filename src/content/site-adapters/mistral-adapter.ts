import type { SiteAdapter } from './adapter-interface';
import { fileInputNear, insertTextCompat } from './adapter-interface';

/**
 * Mistral Le Chat, on chat.mistral.ai (the app now lands on /work).
 *
 * Selectors seen on the live page (December 2026, signed in). The page had no
 * file input after one plain question, so the hint finds none until the site
 * adds one; where attached files are shown is not checked yet.
 */
export class MistralAdapter implements SiteAdapter {
  readonly name = 'Mistral';

  getInputElement(): HTMLElement | null {
    // ProseMirror inside a form. Sent messages are rendered with ProseMirror
    // too, but with contenteditable="false".
    return (
      document.querySelector<HTMLElement>(
        '[data-composer-editor="true"] .ProseMirror[contenteditable="true"]'
      ) ||
      document.querySelector<HTMLElement>('form .ProseMirror[contenteditable="true"]')
    );
  }

  getResponseElements(): HTMLElement[] {
    // The answer part of each assistant message, not its other parts.
    return Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-message-author-role="assistant"] [data-message-part-type="answer"]'
      )
    );
  }

  getUserMessageElements(): HTMLElement[] {
    return Array.from(
      document.querySelectorAll<HTMLElement>('[data-message-author-role="user"]')
    );
  }

  insertText(element: HTMLElement, text: string): void {
    insertTextCompat(element, text);
  }

  getFileInput(): HTMLInputElement | null {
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
