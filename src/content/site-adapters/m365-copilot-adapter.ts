import type { SiteAdapter } from './adapter-interface';
import { fileInputNear, insertTextCompat } from './adapter-interface';

/**
 * Microsoft Copilot on copilot.cloud.microsoft, for work and personal
 * accounts alike: m365.cloud.microsoft/chat, copilot.microsoft.com and
 * copilot.com all redirect there once signed in.
 *
 * Selectors seen on the live page (December 2026). Replies and user messages
 * were checked with a work account only; with a personal account the site
 * refused the automated test question.
 */
export class M365CopilotAdapter implements SiteAdapter {
  readonly name = 'Microsoft 365 Copilot';

  getInputElement(): HTMLElement | null {
    // A Lexical editor on a span, labelled "Message Copilot".
    return (
      document.querySelector<HTMLElement>(
        '[data-chat-input-pill] [contenteditable="true"][data-lexical-editor="true"]'
      ) ||
      document.querySelector<HTMLElement>(
        '[contenteditable="true"][data-lexical-editor="true"][role="textbox"]'
      )
    );
  }

  getResponseElements(): HTMLElement[] {
    return Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="markdown-reply"]')
    );
  }

  getUserMessageElements(): HTMLElement[] {
    return Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid="chatQuestion"]')
    );
  }

  insertText(element: HTMLElement, text: string): void {
    insertTextCompat(element, text);
  }

  getComposerBox(): HTMLElement | null {
    // Work account: attached files show as a group inside the pill, next to
    // the editor. Personal account (new-chat page): there is no pill, and
    // the editor sits in the shared container below; where attached files
    // show there is not checked yet.
    const input = this.getInputElement();
    return (
      input?.closest<HTMLElement>('[data-chat-input-pill]') ??
      input?.closest<HTMLElement>('#m365-chat-input-shared-container') ??
      null
    );
  }

  getFileInput(): HTMLInputElement | null {
    // The page has two file inputs; the composer's own sits in its box.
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
