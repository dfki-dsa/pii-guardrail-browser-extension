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
`;

export const FILE_REVIEW_HOST_ID = 'pg-file-review-host';

export class FileReviewOverlay {
  private host: HTMLDivElement | null = null;
  private view: FileReviewHandle | null = null;
  private keydown: ((event: KeyboardEvent) => void) | null = null;

  constructor(
    private readonly model: FileReviewModel,
    private readonly callbacks: FileReviewOverlayCallbacks,
  ) {}

  /** Show the review and wait for the decision. */
  show(): Promise<FileReviewDecision> {
    this.destroy();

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
    backdrop.appendChild(panel);
    shadow.append(style, backdrop);
    this.host = host;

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
        event.preventDefault();
        finish({ action: 'cancel' });
      };
      document.addEventListener('keydown', this.keydown, true);
      backdrop.addEventListener('click', (event) => {
        if (event.target === backdrop) finish({ action: 'cancel' });
      });

      document.body.appendChild(host);
    });
  }

  /** Remove the overlay. Idempotent. */
  destroy(): void {
    if (this.keydown) {
      document.removeEventListener('keydown', this.keydown, true);
      this.keydown = null;
    }
    this.view?.destroy();
    this.view = null;
    this.host?.remove();
    this.host = null;
  }
}
