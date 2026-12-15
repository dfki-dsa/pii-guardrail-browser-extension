import type { SiteAdapter } from './adapter-interface';
import { fileInputNear, insertTextCompat } from './adapter-interface';

export class GeminiAdapter implements SiteAdapter {
  readonly name = 'Gemini';
  readonly fileHandBack = 'paste' as const;

  getInputElement(): HTMLElement | null {
    // Gemini uses a rich text editor with contentEditable
    return (
      document.querySelector<HTMLElement>('.ql-editor[contenteditable="true"]') ||
      document.querySelector<HTMLElement>(
        '[contenteditable="true"][role="textbox"]'
      ) ||
      document.querySelector<HTMLElement>('[contenteditable="true"]')
    );
  }

  getResponseElements(): HTMLElement[] {
    // Gemini model responses
    return Array.from(
      document.querySelectorAll<HTMLElement>(
        'message-content.model-response-text, .model-response-text'
      )
    );
  }

  getUserMessageElements(): HTMLElement[] {
    return Array.from(
      document.querySelectorAll<HTMLElement>('user-query, .user-query-container')
    );
  }

  insertText(element: HTMLElement, text: string): void {
    insertTextCompat(element, text);
  }

  getComposerBox(): HTMLElement | null {
    // Seen on the live page (December 2026): the message box, its attached
    // file cards and its upload inputs share this container.
    return this.getInputElement()?.closest<HTMLElement>('.text-input-field') ?? null;
  }

  getFileInput(): HTMLInputElement | null {
    return fileInputNear(this.getInputElement());
  }

  observeResponses(callback: (element: HTMLElement) => void): MutationObserver {
    const container = document.querySelector('main') || document.body;
    const seen = new WeakSet<HTMLElement>();

    const observer = new MutationObserver(() => {
      const responses = this.getResponseElements();
      for (const el of responses) {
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
