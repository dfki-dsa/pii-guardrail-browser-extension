/**
 * Privacy Guardrail — Content Script
 *
 * Injected into curated LLM chat pages. Orchestrates:
 * 1. Paste interception → WASM detection → review overlay → anonymized insert
 * 2. Response observation → de-anonymization banner → reveal/hide toggle
 * 3. Feedback logging → adaptive threshold computation
 */

import type { SiteAdapter } from './site-adapters/adapter-interface';
import { ChatGptAdapter } from './site-adapters/chatgpt-adapter';
import { ClaudeAdapter } from './site-adapters/claude-adapter';
import { GeminiAdapter } from './site-adapters/gemini-adapter';
import { GenericAdapter } from './site-adapters/generic-adapter';
import { M365CopilotAdapter } from './site-adapters/m365-copilot-adapter';
import { MistralAdapter } from './site-adapters/mistral-adapter';
import { PerplexityAdapter } from './site-adapters/perplexity-adapter';
import { PasteInterceptor, type ComposerMatch } from './paste-interceptor';
import { decidePasteOwner, describePaste } from './paste-coordinator';
import { FileUploadInterceptor } from './file-upload-interceptor';
import { FileGuardFlow } from './file-guard-flow';
import { createModalTurnQueue } from './modal-turn';
import { sendRuntimeMessageBestEffort } from './runtime-messaging';
import { shouldShowCriticalLocalAiModal } from './critical-local-ai-modal-status';
import { ResponseObserver, collectResponseText } from './response-observer';
import { ConversationFiler } from './conversation-filing';
import { TabLedger } from './tab-ledger';
import { clashingTokens, vaultReplacementMeanings } from './token-clash';
import { PASTE_CLASH_NOTHING_PASTED, PASTE_CLASH_VISIBLE_MS } from './token-clash-copy';
import { composerBox, findLooseTokenAnchors } from './banner-anchor';
import {
  observedTokens,
  readTranscriptText,
  visibleTokens,
} from './transcript-scan';
import { isInEditableRegion } from '../ui/shared/editable-region';
import { centerOverAnchor } from '../ui/shared/anchored-position';
import { ClipboardInterceptor } from './clipboard-interceptor';
import { ReviewOverlay } from '../ui/overlay/overlay';
import type { OverlayContext } from '../ui/overlay/overlay-model';
import { AutoModeController, type ReviewOutcomeCallbacks, type Timings } from './auto-mode';
import { replacedItemsLabel } from '../ui/auto-mode-toast/auto-mode-toast';
import { isAutoMode, pasteReviewModeFor } from '../shared/review-defaults';
import { TurnBannerKeeper } from './turn-banners';
import { ScanningIndicator } from '../ui/scanning-indicator/scanning-indicator';
import { CancelDecisionDialog } from '../ui/cancel-decision-dialog/cancel-decision-dialog';
import { CriticalLocalAiModal } from '../ui/critical-local-ai-modal/critical-local-ai-modal';
import { PageStatusChip } from '../ui/page-status-chip/page-status-chip';
import { chipReasonMessageForStatus, deriveChipReason } from '../shared/page-status-chip-reason';
import { SYSTEM_CHECK_STORAGE_KEY } from '../shared/system-check-storage';
import {
  attachDeAnonBanner,
  hasLiveBanner,
  type AttachedBanner,
} from '../ui/banner/de-anon-banner';
import { anonymize, anonymizeWithVault } from '../shared/anonymizer';
import { EntityMap } from '../shared/entity-map';
import {
  buildConversationScope,
  emptyScope,
  type ConversationScope,
} from '../shared/conversation-scope';
import {
  loadSettings,
  normalizeSettings,
  saveSettings,
  loadConversationRecord,
  saveConversationTokens,
  saveSessionConversationPairs,
  moveConversationTokens,
  conversationRecordExists,
  logFeedback,
  type ConversationRecord,
} from '../shared/storage';
import { findConflictingPattern } from '../shared/list-conflicts';
import {
  type IdentityVaultData,
  type ReplacementMode,
  emptyVaultData,
  loadIdentityVault,
  cloneVaultData,
  commitIdentityVaultIfUnchanged,
  mergeVaultChanges,
  transactIdentityVault,
  vaultFingerprint,
  findRecord,
  activeReplacement,
  normalizeKey,
} from '../shared/identity-vault';
import { placeholder as makePlaceholder } from '../shared/constants';
import {
  generateSyntheticValue,
  supportsSynthetic,
} from '../shared/synthetic-pool';
import type { PreviewResolverFactory } from '../ui/overlay/overlay';
import {
  computeAdaptiveThresholds,
} from '../shared/feedback';
import { prepareReviewSpans } from './review-spans';
import { resolveThreshold } from '../shared/sensitivity-resolver';
import { CONVERSATION_URL_POLL_MS, LOCAL_AI_ACTIVITY_HEARTBEAT_MS, NO_PII_INDICATOR_MS, RESPONSE_DEBOUNCE_MS, CHIP_FADE_MS } from '../shared/constants';
import type { PiiSpan, FeedbackEntry, Settings, AllowlistEntry, BlocklistEntry, CancelDetectionBehavior, NerStatus, NerStatusResponse, SystemCompatibilityStatus, SystemCompatibilityStatusResponse } from '../shared/message-types';

// --- Adapter selection ---

function selectAdapter(): SiteAdapter {
  const host = window.location.hostname;
  if (host.includes('chatgpt.com') || host.includes('chat.openai.com')) {
    return new ChatGptAdapter();
  }
  if (host.includes('claude.ai')) {
    return new ClaudeAdapter();
  }
  if (host.includes('gemini.google.com')) {
    return new GeminiAdapter();
  }
  // Newer sites match their host exactly.
  if (host === 'copilot.cloud.microsoft') {
    return new M365CopilotAdapter();
  }
  if (host === 'www.perplexity.ai') {
    return new PerplexityAdapter();
  }
  if (host === 'chat.mistral.ai') {
    return new MistralAdapter();
  }
  return new GenericAdapter();
}

// --- State ---

const adapter = selectAdapter();
let entityMap = new EntityMap();
let settings: Settings;
let adaptiveThresholds: Record<string, number> = {};
/**
 * Storage key for the conversation on screen.
 *
 * Not a constant: chat sites create the conversation on the first send and
 * rewrite the URL in place, and users switch conversations without a page
 * load. `watchConversationUrl` keeps it current. Nothing reads meaning into
 * how a URL is shaped — what a change meant is never asked.
 */
let conversationUrl = normalizeConversationUrl(window.location.href);

/**
 * The tab ledger: replacement tokens this page session emitted into a
 * composer, with what each stood for at the time.
 *
 * The in-memory map can hold entries restored from storage, and on the "new
 * chat" screen that key is shared with every other tab composing its own
 * first message. Only what this session used is ever filed or persisted.
 * The map can also drop a token this session emitted, when the vault moves
 * its identity to another one; the ledger keeps what it meant — see
 * `TabLedger`.
 */
const sessionPlaceholders = new TabLedger();

/** What storage knows about the conversation on screen. */
let conversationRecord: ConversationRecord = { tokens: [], originals: {} };

/** Unaltered, vault-known tokens last seen on the page. */
let observedOnPage: string[] = [];

/**
 * What may be resolved on this page, rebuilt whenever any of its three
 * sources moves. Never captured by the surfaces that use it: they hold the
 * resolver and ask again, so a banner attached early is not wrong for the
 * life of the page.
 */
let scope: ConversationScope = emptyScope();

/**
 * Banners currently on the page, so their counts can follow the scope.
 * `loose` marks banners placed by the fallback, not on a matched turn.
 */
const attachedBanners: Array<{ banner: AttachedBanner; loose: boolean }> = [];

/** Tokens already reported as present but unresolvable; reported once each. */
const unresolvableReported = new Set<string>();

function normalizeConversationUrl(href: string): string {
  return href.split('?')[0].split('#')[0];
}
let scanningIndicator: ScanningIndicator | null = null;
let pageStatusChip: PageStatusChip | null = null;
let lastSystemStatus: SystemCompatibilityStatus | null = null;
let lastNerStatus: NerStatus | null = null;
/**
 * How this page's message box was last found, or null before any paste has
 * asked. Set from the paste interceptor, which is the only place that finds
 * out — and only at the moment it matters. See `reportComposerLookup`.
 */
let composerMatch: ComposerMatch | null = null;
/**
 * Set once the main-world observer reports a file picker the upload guard
 * cannot hold. Only shown while the guard is on; see `refreshPageStatusChip`.
 */
let unreviewableFilePickerSeen = false;
/**
 * False until the page has been activated: the vault and the conversation
 * scope are restored. The upload guard lets files through until then: it is
 * opt-in, and holding every upload to cover the moments before settings load
 * is the worse trade. See `ensurePageActivated`.
 */
let fileGuardReady = false;
let activityListenersStarted = false;
let lastActivityHeartbeatAt = 0;
let releasePasteInterceptor: (() => void) | null = null;
const pasteInterceptorReady = new Promise<void>((resolve) => {
  releasePasteInterceptor = resolve;
});
/**
 * In-memory copy of the identity vault. Loaded once at init, kept up to
 * date by listening for chrome.storage changes (so an edit made in the
 * options page or another tab is visible here without a reload).
 */
let identityVault: IdentityVaultData = emptyVaultData();

/**
 * One dialog of the extension at a time. A paste review and a file review can
 * fall due together — a clipboard with text and a file in it — and stacked
 * dialogs share one keyboard. With nothing else open a dialog takes its turn
 * synchronously and opens exactly as before; see `modal-turn.ts`.
 */
const modalTurns = createModalTurnQueue();

function isModalTurnBusy(): boolean {
  return modalTurns.isBusy();
}

function runModalTurn<T>(task: () => Promise<T>): Promise<T> {
  return modalTurns.run(task);
}

/**
 * Counts pastes taken for review. A review that had to wait its turn checks
 * it before opening: if it has moved, a newer paste owns the message box.
 */
let pasteGeneration = 0;

/** Whether attached files are held for review right now. */
function fileGuardActive(): boolean {
  return fileGuardReady && !!settings?.enabled && !!settings.fileUploadGuardEnabled;
}

function reportSupportedPageActivity(visible: boolean, force = false): void {
  if (visible && !settings?.enabled) return;
  const now = Date.now();
  if (visible && !force && now - lastActivityHeartbeatAt < LOCAL_AI_ACTIVITY_HEARTBEAT_MS) return;
  lastActivityHeartbeatAt = now;
  sendRuntimeMessageBestEffort({
    type: 'SUPPORTED_PAGE_ACTIVITY',
    payload: { visible },
  });
}

function reportUserActivity(): void {
  if (document.visibilityState !== 'visible') return;
  reportSupportedPageActivity(true);
}

function reportVisibility(): void {
  reportSupportedPageActivity(document.visibilityState === 'visible', true);
}

function startSupportedPageActivityHeartbeat(): void {
  if (activityListenersStarted) return;
  activityListenersStarted = true;
  const options: AddEventListenerOptions = { passive: true };
  window.addEventListener('pointermove', reportUserActivity, options);
  window.addEventListener('pointerdown', reportUserActivity, options);
  window.addEventListener('keydown', reportUserActivity, options);
  window.addEventListener('scroll', reportUserActivity, options);
  window.addEventListener('touchstart', reportUserActivity, options);
  window.addEventListener('paste', reportUserActivity, options);
  window.addEventListener('focus', reportVisibility, options);
  window.addEventListener('blur', () => reportSupportedPageActivity(false, true), options);
  window.addEventListener('pagehide', () => reportSupportedPageActivity(false, true), options);
  document.addEventListener('visibilitychange', reportVisibility);
  reportVisibility();
}

// --- UI indicator ---

async function maybeShowCriticalLocalAiModal(): Promise<void> {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_SYSTEM_COMPATIBILITY_STATUS' }) as SystemCompatibilityStatusResponse;
    const status = response?.payload;
    if (!shouldShowCriticalLocalAiModal(status)) {
      return;
    }

    const modal = new CriticalLocalAiModal(settings.theme, {
      onDismiss: async () => {
        await chrome.runtime.sendMessage({ type: 'DISMISS_CRITICAL_LOCAL_AI_MODAL' });
      },
      onOpenSettings: async () => {
        const url = chrome.runtime.getURL('options/options.html');
        await chrome.runtime.sendMessage({ type: 'OPEN_OPTIONS_PAGE', payload: { url } });
      },
    });
    modal.show();
  } catch (err) {
    if (settings?.debug) {
      console.warn('[PG:content] Failed to show Local AI resource modal', err);
    }
  }
}

/**
 * Refresh the chip from the latest cached system-compatibility + NER state.
 * This must never trigger model loading or any other heavy probe — callers
 * pass status they already received from background broadcasts/storage
 * events or from the lightweight GET_SYSTEM_COMPATIBILITY_STATUS read.
 */
function refreshPageStatusChip(): void {
  if (!pageStatusChip) return;
  const reason = deriveChipReason({
    status: lastSystemStatus,
    nerStatus: lastNerStatus,
    composerMissing: composerMatch === 'none',
    unreviewableFilePicker: unreviewableFilePickerSeen && fileGuardActive(),
  });
  pageStatusChip.update(reason, reason ? chipReasonMessageForStatus(reason, lastSystemStatus) : undefined);
}

/**
 * Record how this page's message box was found.
 *
 * A site can change its DOM at any time, and the worst failure mode available
 * to a privacy tool is the silent one: initialization succeeds, the chip
 * stays green, and every paste goes through unreviewed with nothing said.
 * Three outcomes are distinguished because they mean three different things
 * to the user — protected, protected on a guess, and not protected — and the
 * strongest warning keeps its meaning only if the middle case has its own.
 */
function reportComposerLookup(match: ComposerMatch): void {
  if (match === 'none') {
    // Unconditional, NOT behind `settings.debug`: reaching here means text
    // reached the page without review, or reviewed text never landed. The
    // page's own UI shows nothing either way.
    console.warn(
      '[PG:content] No message box found on this page — neither the one this '
        + 'site adapter knows nor the target of the paste. Text here is not '
        + 'reviewed, and reviewed text has nowhere to be inserted.',
    );

    // The chip owns this surface: it appears on this same paste and says the
    // same thing, and a centred indicator on top of it only covers the text
    // it duplicates. Fall back to the indicator when there is no chip to
    // speak through — a paste that beats `init()` to the chip, or an `init()`
    // that failed before building one.
    if (!pageStatusChip) {
      showIndicator(
        '⚠ Privacy Guardrail could not find this page’s message box',
        INIT_FAILURE_INDICATOR_MS,
      );
    }
  }

  if (composerMatch === match) return;
  composerMatch = match;
  refreshPageStatusChip();
}

async function probeNerStatusIfSafe(): Promise<void> {
  // Probe only when the model is already loaded so we can read its device
  // (WebGPU vs CPU/WASM). When Local AI is off or the model has not been
  // initialized, skip the probe — the chip should not cause an offscreen
  // boot or a model load just to render a status string.
  const safeToProbe = lastSystemStatus?.localAiState !== 'off-user-choice'
    && lastSystemStatus?.localAiState !== 'off-low-memory-auto'
    && lastSystemStatus?.localAiState !== 'off-load-failure'
    && lastSystemStatus?.runtimeState === 'ready';
  if (!safeToProbe) return;
  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_NER_STATUS' }) as NerStatusResponse;
    lastNerStatus = response?.payload ?? null;
    refreshPageStatusChip();
  } catch {
    // Ignore probe failures — the chip continues to render whatever
    // SystemCompatibilityStatus already justifies.
  }
}

async function refreshSystemStatusFromBackground(): Promise<void> {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'GET_SYSTEM_COMPATIBILITY_STATUS' }) as SystemCompatibilityStatusResponse;
    lastSystemStatus = response?.payload ?? null;
    refreshPageStatusChip();
    void probeNerStatusIfSafe();
  } catch {
    // Background unavailable; chip will appear on the next storage update.
  }
}

/**
 * Longer than the routine indicators: this one reports that protection is
 * off, so it must survive a glance away from the screen.
 */
const INIT_FAILURE_INDICATOR_MS = 8000;

/**
 * The message box floating notices line up with. Null early in a page's
 * life, in which case notices fall back to the middle of the window.
 */
function noticeAnchor(): HTMLElement | null {
  return interceptor.composerElement();
}

function showIndicator(text: string, durationMs: number): void {
  const existing = document.getElementById('pg-indicator');
  if (existing) existing.remove();

  const el = document.createElement('div');
  el.id = 'pg-indicator';
  el.textContent = text;
  // Theme-aware palette: dark uses the deep navy pill, light uses a flat
  // white pill with a subtle border. Falls back to the dark style when
  // settings haven't been loaded yet (very first paste at init time).
  const isLight = settings?.theme === 'light';
  const background = isLight ? '#ffffff' : '#1a1a2e';
  const color = isLight ? '#1f2933' : '#e0e0e0';
  const border = isLight ? '1px solid #e4e6eb' : 'none';
  const shadow = isLight
    ? '0 1px 4px rgba(15, 23, 42, 0.08)'
    : '0 2px 12px rgba(0,0,0,0.3)';
  el.style.cssText = `
    position: fixed; bottom: 80px; left: 50%; transform: translateX(-50%);
    background: ${background}; color: ${color}; padding: 8px 16px;
    border: ${border};
    border-radius: 8px; font-size: 13px; z-index: 2147483646;
    box-shadow: ${shadow}; font-family: system-ui, sans-serif;
    transition: opacity 0.3s; pointer-events: none;
  `;
  document.body.appendChild(el);
  // Over the message box, not the middle of the window: a sidebar moves the
  // chat, and a notice about a paste belongs next to where it was pasted.
  centerOverAnchor(el, noticeAnchor());

  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 300);
  }, durationMs);
}

/**
 * Keep `conversationUrl` in step with same-document navigation.
 *
 * Content scripts run in an isolated world, so patching `history.pushState`
 * here would never observe the page's own calls. Polling the URL is the
 * dependable option; `popstate` is added so back/forward registers at once.
 */
function watchConversationUrl(): void {
  const check = (): void => {
    const next = normalizeConversationUrl(window.location.href);
    if (next === conversationUrl) return;
    conversationUrl = next;
    // The message box the notice refers to has been sent or left behind.
    autoMode.dismissNotice();
    void adoptConversation(next);
  };

  window.addEventListener('popstate', check);
  window.setInterval(check, CONVERSATION_URL_POLL_MS);
}

/**
 * Pick up whatever is known about the conversation now on screen.
 *
 * Nothing here decides what the URL change meant. The one question asked is
 * whether a record already exists under the incoming URL, and it is asked for
 * a single purpose: a key that has been on screen as its own conversation
 * before is positive proof that this is a switch, and that is the only thing
 * that clears the tab ledger. Every other URL change leaves the ledger
 * standing, so a conversation the site has just named keeps the tokens
 * composed into it.
 */
async function adoptConversation(next: string): Promise<void> {
  if (await conversationRecordExists(next)) {
    sessionPlaceholders.clear();
    filer.reset();
    if (settings?.debug) {
      console.log(`[PG:content] ${next} is a conversation on record; tab ledger cleared`);
    }
  }
  await loadConversationScope();
  scanPage();
}

/**
 * Read the record for the conversation on screen and rebuild the scope.
 *
 * A read that finishes after the page has moved on is discarded. It could
 * only misdirect what resolves — records hold tokens, not originals — but
 * nothing would come along to correct it.
 */
async function loadConversationScope(): Promise<void> {
  const url = conversationUrl;
  const loaded = await loadConversationRecord(url);
  if (url !== conversationUrl) return;

  conversationRecord = loaded;
  if (!settings?.identityVaultEnabled) {
    // With cross-session memory off the record is the only copy of these
    // originals, and it also carries the numbering the anonymizer continues
    // from. With it on, the vault owns both.
    entityMap = new EntityMap({
      ...loaded.originals,
      ...sessionPlaceholders.entries(entityMap.toStored()),
    });
  }
  rebuildScope();
}

/** This page session's ledger as `token -> original` pairs. */
function ledgerEntries(): Record<string, string> {
  return sessionPlaceholders.entries(entityMap.toStored());
}

/**
 * Recompose what may be resolved, and let every surface that shows it catch
 * up. Cheap and pure, so it runs on every change rather than being kept in
 * step by hand.
 */
function rebuildScope(): void {
  scope = buildConversationScope({
    recordTokens: conversationRecord.tokens,
    recordOriginals: conversationRecord.originals,
    ledger: ledgerEntries(),
    observed: observedOnPage,
    vault: identityVault,
    vaultEnabled: settings?.identityVaultEnabled ?? false,
  });
  turnBanners.reset();
  refreshBanners();
}

/**
 * Files this tab's tokens under whichever conversation they turn up in.
 *
 * The transcript is re-read here rather than reused from the last scan: the
 * filer runs after a paste and after a URL change as well as from the scan,
 * and a move is worth being sure about.
 */
const filer = new ConversationFiler({
  ledger: () => sessionPlaceholders.tokens(),
  observe: (tokens) =>
    visibleTokens(tokens, readTranscriptText(document.body, adapter.getInputElement())),
  currentUrl: () => conversationUrl,
  move: (from, to, tokens) => moveConversationTokens(from, to, tokens),
  onMoved: (from, to, tokens) => {
    if (settings?.debug) {
      console.log(
        `[PG:content] ${tokens.length} token(s) seen at ${to}; moved there from ${from}`,
      );
    }
  },
});

/**
 * Read the page and act on what is there: admit unaltered tokens the vault
 * knows, file this tab's tokens under the conversation they are rendered in,
 * and offer a banner wherever something resolves.
 *
 * Runs on debounced transcript mutation, on URL change and after a paste.
 * Every part of it is idempotent, so no single run has to be the right one.
 */
function scanPage(): void {
  if (!document.body) return;
  // A profile that has never replaced anything has nothing to observe, file
  // or reveal, and this runs on every page mutation. Leave before the walk.
  if (
    sessionPlaceholders.size === 0
    && identityVault.records.length === 0
    && scope.size === 0
  ) {
    return;
  }

  const composer = adapter.getInputElement();
  const transcript = readTranscriptText(document.body, composer);

  const seen = observedTokens(transcript);
  const admitted = seen.filter((token) => vaultKnows(token));
  if (!sameTokens(admitted, observedOnPage)) {
    observedOnPage = admitted;
    rebuildScope();
  }
  reportUnresolvableTokens(seen);

  void filer.run();

  attachLooseBanners(composer, transcript);
}

/** Whether the identity vault can supply an original for `token`. */
function vaultKnows(token: string): boolean {
  if (!settings?.identityVaultEnabled) return false;
  return identityVault.records.some(
    (record) => record.placeholder === token || record.syntheticValue === token,
  );
}

function sameTokens(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const known = new Set(b);
  return a.every((token) => known.has(token));
}

/**
 * Note a token the user can see that this extension will not resolve.
 *
 * Deliberately a `console.debug` and nothing else. It is the one signal that
 * a conversation has drifted out of scope, and it belongs to whoever is
 * debugging that — telling the user about a token nothing can be done with
 * would be noise where the extension is already doing its best.
 */
function reportUnresolvableTokens(seen: readonly string[]): void {
  for (const token of seen) {
    if (scope.has(token) || unresolvableReported.has(token)) continue;
    unresolvableReported.add(token);
    console.debug(
      `[PG:content] ${token} is on this page but no original is known for it.`,
    );
  }
}

/**
 * Offer a banner on any region holding a resolvable token, but only when the
 * adapter's reply selectors match nothing on the page.
 *
 * This is what a rotted selector costs: precision. The banner lands on a
 * block the token sits in rather than on the reply the site knows it to be
 * part of, and it reads inert text only — but it appears, which is the whole
 * difference between a redesign costing polish and costing the feature.
 *
 * If the adapter finds any replies, we trust it to find all of them. A token
 * outside them is then in the user's message, a sidebar title or similar, not
 * in a reply. So the fallback stays off, and its banners from before the first
 * reply matched are removed.
 */
function attachLooseBanners(composer: HTMLElement | null, transcript: string): void {
  const turns = adapter.getResponseElements();
  if (turns.length > 0) {
    detachLooseBanners();
    attachTurnBanners(turns);
    return;
  }

  // One check over the text already in hand, rather than a walk that asks the
  // same question of every node on the page and finds nothing.
  if (scope.size === 0 || !scope.mightResolve(transcript)) return;

  const userMessages = adapter.getUserMessageElements?.() ?? [];
  const box = composerBox(composer, userMessages, adapter.getComposerBox?.() ?? null);
  const anchors = findLooseTokenAnchors(
    document.body,
    turns,
    composer,
    (text) => scope.mightResolve(text) && scope.resolve(text).matches.length > 0,
    box ? [...userMessages, box] : userMessages,
  );
  for (const anchor of anchors) {
    attachBanner(anchor, false);
  }
}

/**
 * Puts a banner back on any recognised reply that should have one and does
 * not; see `turn-banners.ts` for why the response observer alone is not
 * enough, and for how it avoids re-reading every reply on every scan.
 */
const turnBanners = new TurnBannerKeeper({
  hasLiveBanner,
  readText: collectResponseText,
  mightResolve: (text) => scope.mightResolve(text),
  attach: (element) => attachBanner(element, true),
});

function attachTurnBanners(turns: readonly HTMLElement[]): void {
  if (scope.size > 0) turnBanners.reconcile(turns);
}

function detachLooseBanners(): void {
  for (let i = attachedBanners.length - 1; i >= 0; i--) {
    const { banner, loose } = attachedBanners[i];
    if (!loose) continue;
    banner.detach();
    attachedBanners.splice(i, 1);
  }
}

/**
 * Attach a banner, remembering it so its count can follow the scope.
 *
 * The composer is refused here as well as inside the banner. The banner knows
 * what an editable element looks like; only the adapter knows which element
 * this site's message box is, and a turn selector that has rotted onto it
 * must not end up with a reveal control over text the user is about to send.
 *
 * Only banners on a matched turn read form controls. The others are loose,
 * and `detachLooseBanners` may remove them later.
 */
function attachBanner(element: HTMLElement, onMatchedTurn: boolean): boolean {
  if (isInEditableRegion(element, adapter.getInputElement())) return false;

  const banner = attachDeAnonBanner(element, (text) => scope.resolve(text), {
    theme: settings?.theme,
    readFormControls: onMatchedTurn,
  });
  if (!banner) return false;
  // A reply whose banner the site removed gets a new one; the handle of the
  // lost one must not stay behind to be refreshed alongside it.
  for (let i = attachedBanners.length - 1; i >= 0; i--) {
    if (attachedBanners[i].banner.element === element) attachedBanners.splice(i, 1);
  }
  attachedBanners.push({ banner, loose: !onMatchedTurn });
  if (onMatchedTurn) turnBanners.noteAttached(element);
  return true;
}

/**
 * Bring every banner up to date with the current scope, and offer one to
 * replies that had nothing resolvable when they arrived.
 *
 * The second half matters as much as the first: a reply that streamed in
 * before its conversation's record finished loading was passed over, and
 * without this it would stay passed over until the next mutation.
 */
function refreshBanners(): void {
  for (let i = attachedBanners.length - 1; i >= 0; i--) {
    const { banner } = attachedBanners[i];
    if (!banner.element.isConnected) {
      attachedBanners.splice(i, 1);
      continue;
    }
    banner.refresh();
  }

  // `rebuildScope` reset the keeper first, so this looks at every reply.
  attachTurnBanners(adapter.getResponseElements());
}

/**
 * Write this session's tokens under the conversation they were emitted in,
 * then let filing move them if the site renames it.
 *
 * With cross-session memory on, only the tokens are written: the identity
 * vault holds the originals, and a record filed against the wrong
 * conversation then costs precision rather than disclosure. With it off the
 * vault is holding nothing, so the pairs go to session storage — enough to
 * survive a reload and a conversation switch, and gone when the browser
 * closes, which is what the setting's name promises.
 */
async function recordEmittedTokens(): Promise<void> {
  const url = conversationUrl;
  const entries = ledgerEntries();
  const tokens = Object.keys(entries);
  if (tokens.length === 0) return;

  if (settings?.identityVaultEnabled) {
    await saveConversationTokens(url, tokens);
  } else {
    await saveSessionConversationPairs(url, entries);
  }
  filer.noteFiled(url, tokens);

  // The send that follows a paste is what renames the conversation, so this
  // is the moment filing most often has work to do.
  await filer.run();
}

/**
 * Follow a change to the cross-session memory setting.
 *
 * Turning it on brings originals back into reach for every token already
 * filed; turning it off takes them out of reach again. Either way what may be
 * resolved on this page changes, and the surfaces showing it have to be told.
 */
async function reloadVaultAndScope(): Promise<void> {
  identityVault = settings?.identityVaultEnabled
    ? await loadIdentityVault()
    : emptyVaultData();
  await loadConversationScope();
  scanPage();
}

/**
 * Watch the whole page rather than the adapter's reply elements.
 *
 * Filing and observation must keep working when the reply selectors rot, so
 * neither may be driven by them. `document.body` is coarse; the debounce and
 * the early exits in `scanPage` are what make it affordable.
 */
function watchTranscript(): void {
  let timer: number | null = null;
  const schedule = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = null;
      scanPage();
    }, RESPONSE_DEBOUNCE_MS);
  };

  new MutationObserver(schedule).observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  schedule();
}

function waitForDocumentBody(): Promise<void> {
  if (document.body) return Promise.resolve();
  return new Promise((resolve) => {
    document.addEventListener('DOMContentLoaded', () => resolve(), { once: true });
  });
}

// --- Review overlay integration ---

/**
 * Build a preview-only resolver that mirrors what `anonymizeWithVault`
 * would emit, without mutating the live vault. Records already in the
 * vault use their stored replacementMode; new identities follow the
 * current global default. The factory returns a fresh resolver with per-
 * pass dedup state, so each call to `buildPreview` starts clean.
 */
function makePreviewResolverFactory(
  vault: IdentityVaultData,
  defaultMode: ReplacementMode,
): PreviewResolverFactory {
  return () => {
    const seen = new Map<string, string>();
    const pendingByType = new Map<string, number>();
    return (span) => {
      const existing = findRecord(vault, span.text, span.entity_type);
      if (existing) return activeReplacement(existing, defaultMode);
      const key = `${span.entity_type}|${normalizeKey(span.text)}`;
      const cached = seen.get(key);
      if (cached) return cached;
      const baseCounter = vault.counters[span.entity_type] ?? 0;
      const offset = pendingByType.get(span.entity_type) ?? 0;
      pendingByType.set(span.entity_type, offset + 1);
      const idx = baseCounter + offset + 1;
      const ph = makePlaceholder(span.entity_type, idx);
      const synth = supportsSynthetic(span.entity_type)
        ? generateSyntheticValue(span.entity_type, baseCounter + offset)
        : null;
      const rendered = defaultMode === 'synthetic' && synth ? synth : ph;
      seen.set(key, rendered);
      return rendered;
    };
  };
}

/** Vault writes this page has started and not yet seen settle. */
let pendingVaultCommits = 0;
/** One of them did not reach storage; memory holds records storage lacks. */
let vaultCommitLost = false;

/**
 * Follow a vault write to its end.
 *
 * While one is under way, storage events about the vault are not adopted:
 * they can describe a state older than what this page holds in memory, and a
 * paste arriving then would number its identities from the older state. Once
 * the last write settles, memory is brought level with storage in one step —
 * unless a write was lost, in which case memory is the only copy of what the
 * page's own replacements mean and is kept.
 */
function trackVaultCommit<T>(work: Promise<T>, lost: (result: T) => boolean): Promise<T> {
  pendingVaultCommits += 1;
  const settle = (failed: boolean): void => {
    if (failed) vaultCommitLost = true;
    pendingVaultCommits -= 1;
    if (pendingVaultCommits > 0) return;
    const adopt = !vaultCommitLost;
    vaultCommitLost = false;
    if (adopt) void adoptStoredVault();
  };
  work.then(
    (result) => settle(lost(result)),
    () => settle(true),
  );
  return work;
}

async function adoptStoredVault(): Promise<void> {
  if (!settings?.identityVaultEnabled) return;
  let stored: IdentityVaultData;
  try {
    stored = await loadIdentityVault();
  } catch {
    return;
  }
  if (pendingVaultCommits > 0 || !settings?.identityVaultEnabled) return;
  if (vaultFingerprint(stored) === vaultFingerprint(identityVault)) return;
  identityVault = stored;
  rebuildScope();
}

/**
 * Save what a paste did to the vault, without undoing what anyone else did.
 *
 * The paste is already in the message box, so its replacements are fixed.
 * If storage still holds the vault the paste started from, the paste's vault
 * is written as it is. If another tab or the options page has written since,
 * the paste's records and use counts are carried over onto what is stored
 * now, and that is written instead — and tried again for as long as storage
 * keeps moving. The one thing never done is to write over it blind.
 */
function persistPasteVault(base: IdentityVaultData, mine: IdentityVaultData): void {
  const baseFingerprint = vaultFingerprint(base);
  const snapshot = cloneVaultData(mine);
  void trackVaultCommit(
    transactIdentityVault<void>((latest) => ({
      ok: true,
      vault:
        vaultFingerprint(latest) === baseFingerprint
          ? snapshot
          : mergeVaultChanges(base, snapshot, latest),
      value: undefined,
    })),
    (result) => !result.committed,
  ).then(
    (result) => {
      if (!result.committed) console.error('[PG:content] vault save failed: storage kept changing');
    },
    (err) => console.error('[PG:content] vault save failed', err),
  );
}

/**
 * Anonymise the approved spans, updating the entity map and — when it is on —
 * the identity vault. Returns the text to put in the message box.
 *
 * Returns null, and changes nothing, when a replacement would clash: the
 * vault's token for one of the values is one this tab already put into the
 * page for a different value (see `token-clash.ts`). The caller pastes
 * nothing and says so.
 *
 * Shared by the review pop-up and automatic replacement so the two cannot
 * disagree about what a replacement is.
 */
function anonymizeApproved(originalText: string, approvedSpans: PiiSpan[]): string | null {
  if (settings.identityVaultEnabled) {
    // Asked before anything is touched: the map and the ledger below are
    // overwritten by a paste, and what the page's earlier text meant would
    // be gone with them. The ledger alone is asked. It is what this session
    // put into the page; the map can also hold a meaning left from a
    // conversation the tab has since moved on from, which a paste is right
    // to replace.
    const clashing = clashingTokens(
      vaultReplacementMeanings(originalText, approvedSpans, identityVault, settings.defaultReplacementMode),
      (token) => [sessionPlaceholders.original(token)],
    );
    if (clashing.length > 0) {
      if (settings.debug) console.log(`[PG:content] Paste held back: ${clashing.length} replacement clash(es)`);
      return null;
    }

    // Vault path — looks up existing identities, creates new
    // records for first-time PII, writes back to storage so
    // subsequent pastes (in any provider, any session) see the
    // same canonical replacements.
    // Worked on a copy, so the vault this paste started from is still here
    // to say what the paste changed.
    const base = identityVault;
    const result = anonymizeWithVault(
      originalText,
      approvedSpans,
      cloneVaultData(base),
      settings.defaultReplacementMode,
      entityMap,
    );
    entityMap = result.entityMap;
    identityVault = result.vaultData;
    // Persist vault asynchronously — paste should not block on it.
    persistPasteVault(base, identityVault);
    return result.text;
  }

  // Legacy path: per-conversation EntityMap only.
  const result = anonymize(originalText, approvedSpans, entityMap);
  entityMap = result.entityMap;
  return result.text;
}

/** The replacement tokens known to this page that appear in `text`. */
function emittedTokens(text: string): string[] {
  return visibleTokens(
    Array.from(entityMap.entries(), ([replacement]) => replacement),
    text,
  );
}

/**
 * Record what this session put into the page, after `anonymizedText` went
 * into the message box. The reveal banner, copy restore and conversation
 * filing all read from what is recorded here.
 */
function recordReplacement(anonymizedText: string): void {
  // The map may also hold entries restored from storage — on the shared
  // "new chat" key those can belong to another tab's draft — and those are
  // not ours to persist or file.
  for (const replacement of emittedTokens(anonymizedText)) {
    sessionPlaceholders.note(replacement, entityMap.getOriginal(replacement));
  }

  // The ledger just grew, so what may be resolved on this page grew
  // with it — before anything has been written anywhere.
  rebuildScope();
  void recordEmittedTokens();
}

/**
 * Open the review pop-up. Feedback, allowlisting and "edit details" behave
 * the same however the pop-up was reached; only what happens to the paste
 * differs, and that is the caller's.
 */
function openReviewOverlay(
  originalText: string,
  spans: PiiSpan[],
  timings: Timings,
  outcome: ReviewOutcomeCallbacks,
  context: OverlayContext,
): void {
  // Nothing else is open — always the case with document upload review off:
  // the pop-up opens here and now, as it always has, and holds the turn until
  // it has been answered.
  if (!isModalTurnBusy()) {
    mountReviewOverlay(originalText, spans, timings, outcome, context, modalTurns.hold());
    return;
  }

  // A file review or one of its questions is on screen. This pop-up waits
  // for it instead of opening on top. If the user pastes again meanwhile,
  // the newer paste has taken over the message box's held state and this
  // review has nothing left to act on, so it is not opened at all.
  const generation = pasteGeneration;
  void runModalTurn(
    () =>
      new Promise<void>((done) => {
        if (generation !== pasteGeneration) {
          if (settings?.debug) console.log('[PG:content] Queued review superseded by a newer paste');
          done();
          return;
        }
        mountReviewOverlay(originalText, spans, timings, outcome, context, done);
      }),
  ).catch((error) => console.error('[PG:content] Review pop-up could not be opened', error));
}

/**
 * Build and show the pop-up. `release` gives the modal turn back and is
 * called exactly when the pop-up has been answered — after the follow-up
 * question a cancel can ask, since that is a dialog too.
 */
function mountReviewOverlay(
  originalText: string,
  spans: PiiSpan[],
  timings: Timings,
  outcome: ReviewOutcomeCallbacks,
  context: OverlayContext,
  release: () => void,
): void {
  let overlay: ReviewOverlay;
  try {
    overlay = buildReviewOverlay(
      originalText,
      spans,
      timings,
      {
        onConfirm: (approved) => {
          try {
            outcome.onConfirm(approved);
          } finally {
            release();
          }
        },
        onPasteOriginal: () => {
          try {
            outcome.onPasteOriginal();
          } finally {
            release();
          }
        },
        onCancel: () => {
          let pending: unknown;
          try {
            pending = outcome.onCancel();
          } catch (error) {
            release();
            throw error;
          }
          void Promise.resolve(pending).then(release, release);
        },
      },
      context,
    );
    overlay.show(noticeAnchor());
  } catch (error) {
    release();
    throw error;
  }
}

function buildReviewOverlay(
  originalText: string,
  spans: PiiSpan[],
  timings: Timings,
  outcome: ReviewOutcomeCallbacks,
  context: OverlayContext,
): ReviewOverlay {
  return new ReviewOverlay(
    originalText,
    spans,
    {
      ...outcome,

      onFeedback: (entry: FeedbackEntry) => {
        logFeedback(entry);
        // Recompute adaptive thresholds in background
        computeAdaptiveThresholds(settings.minConfidence).then((t) => {
          adaptiveThresholds = t;
        });

        if (settings.debug) {
          console.log('[PG:content] Feedback logged:', entry.correctedType, entry.text);
        }
      },

      onAddToAllowlist: (text: string) => {
        const conflict = findConflictingPattern(text, settings.blocklist);
        if (conflict) {
          showIndicator(
            `⚠ "${conflict}" is on the blocklist. Remove it there before allowlisting.`,
            3000,
          );
          return;
        }

        const entry: AllowlistEntry = {
          pattern: text,
          scope: 'any',
          addedAt: Date.now(),
          source: 'detection',
        };
        const updated = [...settings.allowlist, entry];
        settings = { ...settings, allowlist: updated };
        saveSettings({ allowlist: updated });
      },

      onEditDetails: (text: string) => {
        const url = chrome.runtime.getURL(`options/options.html?allowlist=${encodeURIComponent(text)}`);
        sendRuntimeMessageBestEffort({ type: 'OPEN_OPTIONS_PAGE', payload: { url } });
      },

      // "Auto-mode". Saved straight away: it is the same setting as
      // the toggle in the extension popup, offered here because
      // this is where a user finds out they want it.
      onSetAutoMode: (enabled: boolean) => {
        const pasteReviewMode = pasteReviewModeFor(enabled);
        settings = { ...settings, pasteReviewMode };
        void saveSettings({ pasteReviewMode });
        dismissNoticeIfAutoModeLeft();
      },
    },
    (span: PiiSpan) => resolveThreshold(settings, span.entity_type),
    timings,
    settings.theme,
    settings.identityVaultEnabled
      ? makePreviewResolverFactory(identityVault, settings.defaultReplacementMode)
      : undefined,
    { context, autoMode: isAutoMode(settings) },
  );
}

/**
 * A paste came back with detected items: review it, or — when the user has
 * opted in — replace straight away.
 */
function handleDetectedPii(
  originalText: string,
  rawSpans: PiiSpan[],
  timings?: { totalMs: number },
): void {
  const spans = prepareReviewSpans(originalText, rawSpans, settings, adaptiveThresholds);

  if (spans.length === 0) {
    // After filtering, nothing left — paste original
    showIndicator('✓ No actionable personal data found', NO_PII_INDICATOR_MS);
    interceptor.pasteOriginal(originalText);
    return;
  }

  // Read at decision time: the user may have switched since the paste began.
  if (isAutoMode(settings)) {
    autoMode.replace(originalText, spans, timings);
    return;
  }

  openReviewOverlay(originalText, spans, timings, {
    onConfirm: (approvedSpans: PiiSpan[]) => {
      if (approvedSpans.length === 0) {
        interceptor.pasteOriginal(originalText);
        return;
      }

      const anonymizedText = anonymizeApproved(originalText, approvedSpans);
      if (anonymizedText === null) {
        showIndicator(PASTE_CLASH_NOTHING_PASTED, PASTE_CLASH_VISIBLE_MS);
        return;
      }
      interceptor.pasteAnonymized(anonymizedText);
      recordReplacement(anonymizedText);

      showIndicator(`\u{1F512} ${replacedItemsLabel(approvedSpans.length)}`, CHIP_FADE_MS);

      if (settings.debug && timings) {
        console.log(`[PG:content] Detection: ${timings.totalMs}ms, anonymized ${approvedSpans.length} spans`);
      }
    },

    onPasteOriginal: () => {
      interceptor.pasteOriginal(originalText);
    },

    // Returned, not fired off: the question a cancel can ask is a dialog of
    // its own, and the review's modal turn lasts until it is answered.
    onCancel: () =>
      chooseAfterExplicitScanCancel().then((decision) => {
        if (decision === 'paste-original') {
          interceptor.pasteOriginal(originalText);
        }
        if (settings.debug) {
          console.log(`[PG:content] Overlay cancelled, ${decision === 'paste-original' ? 'original pasted' : 'nothing pasted'}`);
        }
      }),
  }, 'paste');
}

// --- Auto-mode ---

/**
 * Auto-mode itself lives in `auto-mode.ts`, where it can be tested. This is
 * only what it needs from here. The closures matter: `interceptor` and
 * `settings` are not set yet when this line runs.
 */
const autoMode = new AutoModeController({
  composer: {
    insert: (text) => interceptor.pasteAnonymized(text),
    replaceInserted: (oldText, newText) => interceptor.replaceInserted(oldText, newText),
    composerContainsAny: (texts) => interceptor.composerContainsAny(texts),
    composerElement: noticeAnchor,
  },
  theme: () => settings?.theme ?? 'dark',
  thresholdFor: (span) => resolveThreshold(settings, span.entity_type),
  anonymize: anonymizeApproved,
  tokensIn: emittedTokens,
  record: recordReplacement,
  openReview: openReviewOverlay,
  indicate: showIndicator,
  debug: (message) => {
    if (settings?.debug) console.log(`[PG:content] ${message}`);
  },
});

/** The notice belongs to auto-mode; it goes when that is switched off. */
function dismissNoticeIfAutoModeLeft(): void {
  if (!settings?.enabled || !isAutoMode(settings)) autoMode.dismissNotice();
}

// --- Paste interceptor ---

async function chooseAfterExplicitScanCancel(): Promise<'paste-original' | 'drop'> {
  const behavior: CancelDetectionBehavior = settings?.cancelDetectionBehavior ?? 'ask';

  if (behavior === 'paste-original') {
    showIndicator('⚠ Pasted without checking', NO_PII_INDICATOR_MS);
    return 'paste-original';
  }

  if (behavior === 'drop') {
    showIndicator('Detection canceled — nothing pasted', NO_PII_INDICATOR_MS);
    return 'drop';
  }

  const result = await new CancelDecisionDialog(settings?.theme ?? 'dark').show();
  if (result.remember && !result.dismissed) {
    const nextBehavior: CancelDetectionBehavior = result.decision === 'paste-original'
      ? 'paste-original'
      : 'drop';
    await saveSettings({ cancelDetectionBehavior: nextBehavior });
    settings = { ...settings, cancelDetectionBehavior: nextBehavior };
  }

  if (result.decision === 'paste-original') {
    showIndicator('⚠ Pasted without checking', NO_PII_INDICATOR_MS);
  } else {
    showIndicator('Detection canceled — nothing pasted', NO_PII_INDICATOR_MS);
  }

  return result.decision;
}

const interceptor = new PasteInterceptor(adapter, {
  onAnalyzing: () => {
    // A new paste supersedes the last one: its Undo would now be ambiguous
    // about which text it means.
    pasteGeneration += 1;
    autoMode.dismissNotice();
    scanningIndicator?.stop();
    scanningIndicator = new ScanningIndicator(settings.theme, () => {
      interceptor.cancelActiveDetection();
    }, noticeAnchor());
    scanningIndicator.start();
  },

  onNoPii: (text) => {
    scanningIndicator?.stop();
    scanningIndicator = null;
    showIndicator('\u2713 No personal data found', NO_PII_INDICATOR_MS);
    interceptor.pasteOriginal(text);
  },

  onPiiDetected: (text, spans, timings) => {
    scanningIndicator?.stop();
    scanningIndicator = null;
    handleDetectedPii(text, spans, timings);
  },

  onError: (error) => {
    scanningIndicator?.stop();
    scanningIndicator = null;
    showIndicator(`\u26A0 Privacy Guardrail error: ${error}`, 3000);
  },

  onCanceled: (explicitUserCancel) => {
    scanningIndicator?.stop();
    scanningIndicator = null;
    if (!explicitUserCancel) {
      showIndicator('Detection canceled', NO_PII_INDICATOR_MS);
    }
  },

  // A dialog like any other: it waits for one that is already open.
  onExplicitCancelDecision: async () => runModalTurn(() => chooseAfterExplicitScanCancel()),

  onComposerLookup: reportComposerLookup,
}, {
  // Settings first, then — when protection is on, at load or later — the
  // vault and the scope. A paste held while protection is being switched on
  // without a reload waits for the vault it is about to write to.
  waitForReady: async () => {
    await pasteInterceptorReady;
    await pageActivation?.catch(() => undefined);
  },
  // With document upload review off this always answers `text`, and the
  // paste path is exactly what it was.
  pasteOwner: (event) => decidePasteOwner(describePaste(event), fileGuardActive()),
});

// Register synchronously at document_start so page scripts cannot win the
// capture-phase race while this content script restores local state.
interceptor.start();

// --- Document upload guard (experimental, ADR-0003) ---

const fileGuardFlow: FileGuardFlow = new FileGuardFlow({
  interceptor: {
    reinject: (held, files) => fileUploadInterceptor.reinject(held, files),
    confirmAttached: (names) => fileUploadInterceptor.confirmAttached(names),
    endPageDrag: (target) => fileUploadInterceptor.endPageDrag(target),
  },
  getSettings: () => settings,
  updateSettings: async (patch) => {
    await saveSettings(patch);
    settings = { ...settings, ...patch };
  },
  getVault: () => identityVault,
  // Straight from storage: what another tab saved while a review was open.
  loadFreshVault: () => loadIdentityVault(),
  // Written only if storage still holds the vault the files were rebuilt on.
  // When it does not, the flow is told what storage holds and rebuilds.
  commitVault: (vault, expectedBase) =>
    trackVaultCommit(
      commitIdentityVaultIfUnchanged(vault, expectedBase ?? identityVault).then((result) => {
        if (result.committed) identityVault = result.vault;
        return result;
      }),
      () => false,
    ),
  withModalTurn: runModalTurn,
  getEntityMap: () => entityMap,
  commitEntityMap: (next) => {
    entityMap = next;
  },
  recordTokens: (tokens) => {
    // The same bookkeeping as after a paste: what this session put on the
    // page joins the tab ledger, the scope grows, and the tokens are filed.
    for (const token of tokens) sessionPlaceholders.note(token, entityMap.getOriginal(token));
    rebuildScope();
    void recordEmittedTokens();
  },
  emittedOriginal: (token) => sessionPlaceholders.original(token),
  getAdaptiveThresholds: () => adaptiveThresholds,
  addToAllowlist: (text) => {
    if (findConflictingPattern(text, settings.blocklist)) return;
    const entry: AllowlistEntry = { pattern: text, scope: 'any', addedAt: Date.now(), source: 'detection' };
    const updated = [...settings.allowlist, entry];
    settings = { ...settings, allowlist: updated };
    void saveSettings({ allowlist: updated });
  },
  addToBlocklist: (text, entityType) => {
    if (findConflictingPattern(text, settings.allowlist)) return;
    const entry: BlocklistEntry = { pattern: text, scope: entityType, addedAt: Date.now(), source: 'manual' };
    const updated = [...settings.blocklist, entry];
    settings = { ...settings, blocklist: updated };
    void saveSettings({ blocklist: updated });
  },
});

const fileUploadInterceptor: FileUploadInterceptor = new FileUploadInterceptor({
  adapter,
  isActive: fileGuardActive,
  onHeld: (held) => void fileGuardFlow.handle(held),
});

// Registered synchronously as well, and after the paste interceptor: for a
// clipboard that carries files and text, the text path decides first.
fileUploadInterceptor.start();

// The main-world observer reports pickers no isolated-world listener can see.
// The message carries no file data, only that such a picker was opened.
window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window) return;
  const data = event.data as { source?: unknown; kind?: unknown } | null;
  if (data?.source !== 'pg-file-picker-observe' || data.kind !== 'UNREVIEWABLE_FILE_PICKER') return;
  if (unreviewableFilePickerSeen) return;
  unreviewableFilePickerSeen = true;
  refreshPageStatusChip();
});

// --- Response observer with de-anonymization banners ---

const responseObserver = new ResponseObserver(adapter, {
  onResponseWithPlaceholders: (element) => {
    // Resolved against the scope in memory rather than a fresh storage read:
    // the banner holds the resolver and asks again, so there is nothing to
    // wait for here and nothing to go stale.
    if (attachBanner(element, true) && settings.debug) {
      console.log('[PG:content] De-anonymization banner attached to response');
    }
  },
  hasKnownSynthetic: (text) => {
    if (!settings.identityVaultEnabled) return false;
    for (const record of identityVault.records) {
      if (record.syntheticValue && text.includes(record.syntheticValue)) {
        return true;
      }
    }
    return false;
  },
});

// --- Clipboard interceptor (toast-based de-anonymization) ---

const clipboardInterceptor = new ClipboardInterceptor({
  resolve: async (text: string) => scope.resolve(text),
  anchor: noticeAnchor,
});

// --- Settings listener ---

chrome.runtime.onMessage.addListener((message, _sender, sendResponse): undefined => {
  if (message.type === 'GET_PAGE_PROTECTION_STATE') {
    // Answered synchronously: the popup asks the active tab when it opens,
    // and a page that has not been pasted into yet answers `null` rather than
    // claiming anything about a lookup that never happened.
    sendResponse({
      type: 'PAGE_PROTECTION_STATE',
      payload: { composerMatch },
    });
    return undefined;
  }

  if (message.type === 'SETTINGS_UPDATED') {
    applySettings(message.payload, 'updated from the popup');
  }
  return undefined;
});

/**
 * Take on settings that changed while the page is open.
 *
 * They arrive two ways — a message from the popup, a storage event from
 * anywhere — and both hand over the object exactly as it was written. It is
 * normalised here, once, so nothing that reads `settings` afterwards has to
 * wonder whether a value is one this version knows.
 */
function applySettings(raw: unknown, how: string): void {
  const next = normalizeSettings(raw);
  const vaultToggled = settings?.identityVaultEnabled !== next.identityVaultEnabled;
  settings = next;
  interceptor.setEnabled(settings.enabled);
  dismissNoticeIfAutoModeLeft();
  // A page that loaded with protection off has restored nothing yet. Switching
  // protection on has to finish that work here, or paste review comes back
  // while file review, the vault and the reveal banners stay off until reload.
  if (settings.enabled) void ensurePageActivated().catch(reportActivationFailure);
  // Turning document upload review on or off changes whether an
  // unreviewable file picker is worth a warning.
  refreshPageStatusChip();
  if (vaultToggled) void reloadVaultAndScope();
  clipboardInterceptor.setTheme(settings.theme);
  clipboardInterceptor.setEnabled(settings.enabled && settings.clipboardInterceptEnabled);
  pageStatusChip?.setTheme(settings.theme);
  if (!settings.enabled || settings.nerProvider === 'off') {
    reportSupportedPageActivity(false, true);
  } else {
    reportVisibility();
  }
  if (settings.debug) {
    console.log(`[PG:content] Settings ${how}`);
  }
}

// --- Initialize ---

async function init(): Promise<void> {
  // Load settings and adaptive thresholds
  settings = await loadSettings();
  interceptor.setEnabled(settings.enabled);

  // Registered whether or not protection is on: a settings change written to
  // storage is one of the two ways this page learns it has been switched on.
  watchStorage();

  if (!settings.enabled) {
    releasePasteInterceptor?.();
    releasePasteInterceptor = null;
    if (settings.debug) {
      console.log('[PG:content] Extension disabled, not activating');
    }
    return;
  }

  await ensurePageActivated();
}

/**
 * The one run of `activatePage`, or null while protection has never been on
 * for this page.
 */
let pageActivation: Promise<void> | null = null;

/**
 * Bring the page fully to life, once: status chip, adaptive thresholds, the
 * identity vault, the conversation scope, the observers and the upload guard.
 *
 * Called from `init` when the page loads with protection on, and from
 * `applySettings` when protection is switched on later. Every caller gets the
 * same promise, so two settings events arriving together cannot start the
 * observers twice.
 */
function ensurePageActivated(): Promise<void> {
  pageActivation ??= activatePage();
  return pageActivation;
}

/**
 * React to changes made elsewhere (popup, options page, other tabs).
 *
 * Without the vault half, a user editing the synthetic value of "John Doe" in
 * the options page would still see the old value applied to subsequent pastes
 * in this tab until reload.
 */
function watchStorage(): void {
  if (typeof chrome === 'undefined' || !chrome.storage?.onChanged) return;
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    // A page that has never been activated holds no vault and shows no chip;
    // activation reads both fresh when it happens.
    const activated = pageActivation !== null;
    // While a write of this page's own is under way the event may describe
    // an older vault than the one in memory; `trackVaultCommit` catches up
    // with storage when the write settles.
    if (activated && changes['pg_identity_vault'] && pendingVaultCommits === 0) {
      const next = changes['pg_identity_vault'].newValue;
      if (next && Array.isArray(next.records)) {
        identityVault = next;
        rebuildScope();
        if (settings.debug) {
          console.log('[PG:content] Vault reloaded from storage event');
        }
      }
    }
    if (changes['pg_settings']?.newValue) {
      applySettings(changes['pg_settings'].newValue, 'reloaded from storage event');
    }
    if (activated && changes[SYSTEM_CHECK_STORAGE_KEY]) {
      // System-check storage updates carry the freshest tier, localAiState,
      // and modal pending/dismissed flags. Re-derive the chip without
      // sending another message to the background.
      const next = changes[SYSTEM_CHECK_STORAGE_KEY].newValue as SystemCompatibilityStatus | undefined;
      lastSystemStatus = next ?? null;
      refreshPageStatusChip();
    }
  });
}

async function activatePage(): Promise<void> {
  await waitForDocumentBody();
  await maybeShowCriticalLocalAiModal();

  pageStatusChip = new PageStatusChip(settings.theme);
  await refreshSystemStatusFromBackground();

  adaptiveThresholds = await computeAdaptiveThresholds(settings.minConfidence);

  // Restore identity vault (cross-session, cross-provider) before the
  // conversation record: the record's tokens resolve through it.
  if (settings.identityVaultEnabled) {
    identityVault = await loadIdentityVault();
  }

  await loadConversationScope();

  releasePasteInterceptor?.();
  releasePasteInterceptor = null;

  // The vault and the scope the upload guard writes to are in place.
  fileGuardReady = true;
  refreshPageStatusChip();

  // Start observation and clipboard restoration after the DOM is available.
  startSupportedPageActivityHeartbeat();
  watchConversationUrl();
  watchTranscript();
  responseObserver.start();
  clipboardInterceptor.setTheme(settings.theme);
  // Read again rather than assumed: protection may have been switched off
  // while the vault and the scope were loading.
  clipboardInterceptor.setEnabled(settings.enabled && settings.clipboardInterceptEnabled);
  clipboardInterceptor.start();

  if (settings.debug) {
    console.log(`[PG:content] Privacy Guardrail active on ${adapter.name} (${window.location.hostname})`);
    console.log(`[PG:content] Adaptive thresholds:`, adaptiveThresholds);
    console.log(`[PG:content] Conversation scope size: ${scope.size}`);
    console.log(`[PG:content] Vault size: ${identityVault.records.length}`);
  }
}

void init().catch(reportActivationFailure);

function reportActivationFailure(error: unknown): void {
  // Do not leave an initial paste held if local state restoration fails.
  // Disabling the interceptor restores the user's original paste through the
  // guarded handoff rather than silently dropping it.
  interceptor.setEnabled(false);
  releasePasteInterceptor?.();
  releasePasteInterceptor = null;

  // Report unconditionally — NOT behind `settings.debug`. Reaching here means
  // paste review is off for the rest of this page's lifetime: activation runs
  // once and is not retried, so a later settings event lands here again
  // rather than starting it over, and none can arrive at all if the runtime
  // context is what failed. A privacy tool that has stopped reviewing pastes
  // must say so rather than let the user keep pasting while believing they
  // are covered.
  console.error(
    '[PG:content] Initialization failed — paste review is OFF for this page. '
      + 'Reload the page to retry.',
    error,
  );

  void waitForDocumentBody().then(() => {
    showIndicator(
      '\u26A0 Privacy Guardrail is off for this page \u2014 reload to retry',
      INIT_FAILURE_INDICATOR_MS,
    );
  });
}
