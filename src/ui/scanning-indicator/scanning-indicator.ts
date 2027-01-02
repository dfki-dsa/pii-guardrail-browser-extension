/**
 * Privacy Guardrail — Scanning Indicator (Shadow DOM)
 *
 * Persistent status toast shown while PII detection is actively running.
 */

import { SHADOW_DESIGN_SYSTEM_STYLES } from '../shared/shadow-design-system';
import { centerOverAnchor } from '../shared/anchored-position';
import { MODAL_HOSTS } from '../shared/modal-stack';

const SCANNING_INDICATOR_STYLES = `
  ${SHADOW_DESIGN_SYSTEM_STYLES}

  .pg-indicator {
    position: fixed;
    bottom: 80px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 2147483646;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px 11px 12px;
    border-radius: var(--pg-radius-md);
    font-size: 13px;
    line-height: 1.4;
    pointer-events: auto;
    white-space: nowrap;
    overflow: hidden;
    animation: pg-design-pop-in 160ms ease-out;
  }

  .pg-progress-track {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 3px;
    background: rgb(148 163 184 / 22%);
    overflow: hidden;
  }

  .pg-progress-bar {
    height: 100%;
    width: 38%;
    background: var(--pg-color-accent);
    border-radius: 999px;
    animation: pg-progress-indeterminate 1.25s ease-in-out infinite;
  }

  .pg-progress-bar[data-determinate="true"] {
    animation: none;
    transition: width 180ms ease-out;
  }

  .pg-indicator[data-state="warning"] .pg-progress-bar {
    background: var(--pg-color-warning);
  }

  @keyframes pg-progress-indeterminate {
    0% {
      transform: translateX(-110%);
    }

    100% {
      transform: translateX(320%);
    }
  }

  .pg-status-dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: var(--pg-color-accent);
    box-shadow: 0 0 0 3px rgb(29 78 216 / 18%);
    flex: 0 0 auto;
  }

  .pg-indicator[data-state="warning"] .pg-status-dot {
    background: var(--pg-color-warning);
    box-shadow: 0 0 0 3px rgb(245 158 11 / 20%);
  }

  .pg-label {
    display: inline;
  }

  .pg-ellipsis {
    display: inline-block;
    min-width: 1.6em;
  }

  .pg-ellipsis::after {
    content: '.';
    display: inline-block;
    text-align: left;
    animation: pg-ellipsis-cycle 1.2s steps(1, end) infinite;
  }

  .pg-cancel {
    margin-left: 4px;
    padding: 5px 9px;
  }

  .pg-counter {
    color: inherit;
  }

  @keyframes pg-ellipsis-cycle {
    0%, 33.333% {
      content: '.';
    }

    33.334%, 66.666% {
      content: '..';
    }

    66.667%, 100% {
      content: '...';
    }
  }

  @media (max-width: 420px) {
    .pg-indicator {
      max-width: calc(100vw - 32px);
      white-space: normal;
    }
  }
`;

function shortenFileName(name: string): string {
  return name.length > 40 ? `${name.slice(0, 24)}…${name.slice(-12)}` : name;
}

export class ScanningIndicator {
  private host: HTMLDivElement;
  private shadow: ShadowRoot;
  private indicatorEl: HTMLDivElement | null = null;
  private labelEl: HTMLSpanElement | null = null;
  private counterEl: HTMLSpanElement | null = null;
  private progressBarEl: HTMLDivElement | null = null;
  private mounted = false;
  private tierTwoTimer: number | null = null;
  private tierThreeTimer: number | null = null;
  private tierFourTimer: number | null = null;
  private counterInterval: number | null = null;
  private startTimeMs: number | null = null;
  private cancelInvoked = false;
  private progressLabel: string | null = null;
  private readonly theme: 'dark' | 'light';
  private readonly onCancel?: () => void;
  /** The message box being pasted into; the indicator lines up with it. */
  private readonly anchor: HTMLElement | null;
  private readonly keydownHandler = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || !this.mounted) return;
    if (!this.ownsEscape()) return;
    event.preventDefault();
    this.invokeCancel();
  };

  constructor(
    theme: 'dark' | 'light' = 'dark',
    onCancel?: () => void,
    anchor: HTMLElement | null = null,
  ) {
    this.theme = theme;
    this.onCancel = onCancel;
    this.anchor = anchor;
    this.host = document.createElement('div');
    this.host.id = 'pg-scanning-indicator-host';
    this.shadow = this.host.attachShadow({ mode: 'closed' });
    this.render();
  }

  start(): void {
    if (this.mounted) {
      return;
    }

    this.indicatorEl?.setAttribute('data-state', 'active');
    this.setLabel('Scanning for personal data');
    this.hideCounter();
    document.body.appendChild(this.host);
    this.mounted = true;
    centerOverAnchor(this.indicatorEl, this.anchor);
    this.cancelInvoked = false;
    this.startTimeMs = Date.now();
    document.addEventListener('keydown', this.keydownHandler, true);
    this.scheduleTierTwoEscalation();
    this.scheduleTierThreeCounter();
    this.scheduleTierFourWarning();
  }

  stop(): void {
    this.clearTimers();

    if (!this.mounted) {
      return;
    }

    this.host.remove();
    this.mounted = false;
    document.removeEventListener('keydown', this.keydownHandler, true);
  }

  /**
   * Show an indeterminate progress bar with a custom status message (for
   * example while OCR or PDF extraction is reading a file before scanning).
   */
  setStatus(label: string): void {
    this.progressLabel = label;
    this.setLabel(label);
    if (this.progressBarEl) {
      this.progressBarEl.removeAttribute('data-determinate');
      this.progressBarEl.style.width = '';
    }
  }

  /**
   * Show determinate progress for a file scanned in parts: "Scanning
   * report.csv (part 3 of 12)". Once called, the label is owned by progress
   * and the time-based "Still scanning" wording no longer replaces it; the
   * elapsed counter and the long-running warning state still apply.
   */
  setProgress(completedWindows: number, totalWindows: number, fileName?: string): void {
    const subject = fileName ? `Scanning ${shortenFileName(fileName)}` : 'Scanning for personal data';
    if (totalWindows <= 1) {
      this.progressLabel = subject;
      if (this.progressBarEl) {
        this.progressBarEl.removeAttribute('data-determinate');
        this.progressBarEl.style.width = '';
      }
    } else {
      const part = Math.min(totalWindows, Math.max(1, completedWindows + 1));
      this.progressLabel = `${subject} (part ${part} of ${totalWindows})`;
      if (this.progressBarEl) {
        const pct = Math.min(100, Math.max(8, Math.round((completedWindows / totalWindows) * 100)));
        this.progressBarEl.setAttribute('data-determinate', 'true');
        this.progressBarEl.style.width = `${pct}%`;
      }
    }
    this.setLabel(this.progressLabel);
  }

  private render(): void {
    this.shadow.innerHTML = `
      <style>${SCANNING_INDICATOR_STYLES}</style>
      <div class="pg-indicator pg-design-surface" data-theme="${this.theme}" data-state="active" role="status" aria-live="polite" aria-atomic="true">
        <span class="pg-status-dot" aria-hidden="true"></span>
        <span class="pg-label pg-design-muted">Scanning for personal data</span>
        <span class="pg-counter"></span>
        <span class="pg-ellipsis" aria-hidden="true"></span>
        <button class="pg-cancel pg-design-button pg-design-button-subtle" type="button">Cancel</button>
        <div class="pg-progress-track" aria-hidden="true"><div class="pg-progress-bar"></div></div>
      </div>
    `;

    this.indicatorEl = this.shadow.querySelector('.pg-indicator');
    this.labelEl = this.shadow.querySelector('.pg-label');
    this.counterEl = this.shadow.querySelector('.pg-counter');
    this.progressBarEl = this.shadow.querySelector('.pg-progress-bar');
    this.shadow.querySelector('.pg-cancel')?.addEventListener('click', () => {
      this.invokeCancel();
    });
  }

  /**
   * Escape is this indicator's only when nothing else is in front of it. A
   * dialog of the extension (a paste review, a file review) answers Escape
   * itself, and a scan running behind it must not be cancelled by the key
   * that closes it. With two scans at once (a paste and a file), Escape goes
   * to the one shown last; the other keeps its Cancel button.
   */
  private ownsEscape(): boolean {
    if (document.querySelector(MODAL_HOSTS)) return false;
    const indicators = document.querySelectorAll('#pg-scanning-indicator-host');
    return indicators[indicators.length - 1] === this.host;
  }

  private invokeCancel(): void {
    if (this.cancelInvoked) return;
    this.cancelInvoked = true;
    this.onCancel?.();
  }

  private scheduleTierTwoEscalation(): void {
    this.tierTwoTimer = window.setTimeout(() => {
      this.setLabel('Still scanning');
      this.tierTwoTimer = null;
    }, 2000);
  }

  private scheduleTierThreeCounter(): void {
    this.tierThreeTimer = window.setTimeout(() => {
      this.setLabel('Still scanning');
      this.updateCounterText();
      this.counterInterval = window.setInterval(() => {
        this.updateCounterText();
      }, 1000);
      this.tierThreeTimer = null;
    }, 15000);
  }

  private scheduleTierFourWarning(): void {
    this.tierFourTimer = window.setTimeout(() => {
      this.indicatorEl?.setAttribute('data-state', 'warning');
      this.setLabel('This is taking unusually long');
      this.tierFourTimer = null;
    }, 120000);
  }

  private clearTimers(): void {
    if (this.tierTwoTimer !== null) {
      clearTimeout(this.tierTwoTimer);
      this.tierTwoTimer = null;
    }

    if (this.tierThreeTimer !== null) {
      clearTimeout(this.tierThreeTimer);
      this.tierThreeTimer = null;
    }

    if (this.tierFourTimer !== null) {
      clearTimeout(this.tierFourTimer);
      this.tierFourTimer = null;
    }

    if (this.counterInterval !== null) {
      clearInterval(this.counterInterval);
      this.counterInterval = null;
    }

    this.startTimeMs = null;
  }

  private setLabel(text: string): void {
    if (this.labelEl) {
      // Determinate progress says more than "Still scanning" does.
      this.labelEl.textContent = this.progressLabel ?? text;
    }
  }

  private hideCounter(): void {
    if (this.counterEl) {
      this.counterEl.textContent = '';
    }
  }

  private updateCounterText(): void {
    if (!this.counterEl || this.startTimeMs === null) {
      return;
    }

    const elapsedSeconds = Math.floor((Date.now() - this.startTimeMs) / 1000);
    this.counterEl.textContent = ` · ${elapsedSeconds}s`;
  }
}
