/**
 * Privacy Guardrail — file review overlay (Shadow DOM)
 *
 * The in-page surface for reviewing one held file: a closed shadow root, a
 * backdrop, and the identity-grouped review inside it. Resolves once with
 * what the user decided. Escape and the backdrop are "Cancel", which uploads
 * nothing; there is no Enter shortcut, because a wrong rebuild is worse than
 * a wrong paste and should take a deliberate click.
 */

import type { SegmentSpan } from '../../shared/file-formats/types';
import { isCoveredByLaterModal, onRemovedFromPage } from '../shared/modal-stack';
import {
  FILE_REVIEW_STYLES,
  mountFileReview,
  type FileReviewCallbacks,
  type FileReviewHandle,
  type FileReviewModel,
} from './file-review-view';

export type FileReviewDecision =
  | { action: 'replace'; spans: SegmentSpan[] }
  | { action: 'upload-original' }
  | { action: 'cancel' };

export type FileReviewOverlayCallbacks = Pick<
  FileReviewCallbacks,
  'preview' | 'onAddToAllowlist' | 'onAddToBlocklist'
>;

const OVERLAY_STYLES = `
  :host { all: initial; }
  .backdrop {
    position: fixed; inset: 0; z-index: 2147483647;
    display: flex; align-items: center; justify-content: center; padding: 20px;
    background: rgb(15 23 42 / 55%);
  }
  .panel {
    width: min(720px, 100%); max-height: min(86vh, 900px); overflow-y: auto;
    background: #ffffff; border-radius: 12px; border: 1px solid rgb(14 23 38 / 10%);
    box-shadow: 0 24px 60px rgb(15 23 42 / 35%);
  }
  ${FILE_REVIEW_STYLES}
  /* The list scrolls; the decision stays in view below it. */
  .panel .pgfr-foot {
    position: sticky; bottom: 0; background: #ffffff;
    border-top: 1px solid rgb(14 23 38 / 8%); border-radius: 0 0 12px 12px;
  }
`;

export const FILE_REVIEW_HOST_ID = 'pg-file-review-host';

export class FileReviewOverlay {
  private host: HTMLDivElement | null = null;
  private view: FileReviewHandle | null = null;
  private keydown: ((event: KeyboardEvent) => void) | null = null;
  private stopWatchingRemoval: (() => void) | null = null;
  /** What had focus before the review opened, to give it back on close. */
  private previousActive: Element | null = null;

  constructor(
    private readonly model: FileReviewModel,
    private readonly callbacks: FileReviewOverlayCallbacks,
  ) {}

  /** Show the review and wait for the decision. */
  show(): Promise<FileReviewDecision> {
    this.destroy();
    this.previousActive = document.activeElement;

    const host = document.createElement('div');
    host.id = FILE_REVIEW_HOST_ID;
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = OVERLAY_STYLES;
    const backdrop = document.createElement('div');
    backdrop.className = 'backdrop';
    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-label', 'Review personal data in this file');
    panel.tabIndex = -1;
    backdrop.appendChild(panel);
    shadow.append(style, backdrop);
    this.host = host;

    // Keys pressed inside the review belong to the review. They reach its
    // controls as usual and stop here, before any listener on the document:
    // a paste review open behind this one treats Enter there as "confirm".
    // Unless another dialog has opened over this one: focus may still be in
    // here, but the keys are for the dialog on top and have to get to it.
    host.addEventListener('keydown', (event) => {
      if (!isCoveredByLaterModal(host)) event.stopPropagation();
    });

    return new Promise((resolve) => {
      const finish = (decision: FileReviewDecision): void => {
        this.destroy();
        resolve(decision);
      };

      this.view = mountFileReview(panel, this.model, {
        ...this.callbacks,
        onConfirm: (spans) => finish({ action: 'replace', spans }),
        onUploadOriginal: () => finish({ action: 'upload-original' }),
        onCancel: () => finish({ action: 'cancel' }),
      });

      this.keydown = (event: KeyboardEvent) => {
        if (event.key !== 'Escape') return;
        // Removed from the page by the page itself: nothing here to close,
        // and the key is not this review's to stop.
        if (!host.isConnected) return;
        // One Escape closes one dialog, the one on top. When that is another
        // dialog, opened over this review, the key is left untouched for it.
        if (isCoveredByLaterModal(host)) return;
        event.preventDefault();
        // And when it is this one, the same key press must not go on to
        // cancel whatever is open behind.
        event.stopImmediatePropagation();
        finish({ action: 'cancel' });
      };
      document.addEventListener('keydown', this.keydown, true);
      backdrop.addEventListener('click', (event) => {
        if (event.target === backdrop) finish({ action: 'cancel' });
      });

      document.body.appendChild(host);
      // Taken off the page by the page: nothing uploads, and the turn is given back.
      this.stopWatchingRemoval = onRemovedFromPage(host, () => finish({ action: 'cancel' }));
      // Focus moves into the review, onto the action that uploads nothing,
      // so the keyboard is not left driving whatever was focused underneath.
      const initial = panel.querySelector<HTMLElement>('#pg-file-cancel-btn') ?? panel;
      initial.focus({ preventScroll: true });
    });
  }

  /** Remove the overlay. Idempotent. */
  destroy(): void {
    this.stopWatchingRemoval?.();
    this.stopWatchingRemoval = null;
    if (this.keydown) {
      document.removeEventListener('keydown', this.keydown, true);
      this.keydown = null;
    }
    this.view?.destroy();
    this.view = null;
    this.host?.remove();
    this.host = null;

    const previous = this.previousActive;
    this.previousActive = null;
    if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
  }
}
