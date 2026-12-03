/**
 * Privacy Guardrail — upload guard flow
 *
 * What happens to files between the moment they are held and the moment some
 * of them are handed back to the page: classify, ask about what cannot be
 * reviewed, scan, review, rebuild, re-inject, confirm.
 *
 * Fail closed throughout. A scan error, a rebuild that would change the
 * file's structure, or no way to hand the file back all end with nothing
 * uploaded. The original reaches the page only by a choice the user made.
 * File contents are never logged.
 */

import type { FileUploadInterceptor, HeldUpload } from './file-upload-interceptor';
import { EntityMap } from '../shared/entity-map';
import {
  MAX_FILE_GUARD_FILES,
  scanDocument,
  type DetectPiiFn,
  type ScanDocumentResult,
  type SegmentSpan,
  type UnsupportedFileReason,
} from '../shared/file-formats';
import {
  createRuntimeDetect,
  prepareFile,
  sanitizePreparedFile,
  toOutputFile,
  unsupportedReasonText,
  type PrepareResult,
  type PreparedFile,
  type SanitizeContext,
} from '../shared/file-review/file-pipeline';
import type { IdentityVaultData } from '../shared/identity-vault';
import type { EntityType, Settings, UnsupportedFileBehavior } from '../shared/message-types';
import {
  downloadFile,
  showFileFailureDialog,
  showFileNotice,
  showUnsupportedFileDialog,
} from '../ui/file-guard-dialogs/file-guard-dialogs';
import { FileReviewOverlay } from '../ui/file-review-overlay/file-review-overlay';
import type { FileReviewPreview } from '../ui/file-review-overlay/file-review-view';
import { ScanningIndicator } from '../ui/scanning-indicator/scanning-indicator';

export interface FileGuardFlowDeps {
  interceptor: Pick<FileUploadInterceptor, 'reinject' | 'confirmAttached' | 'dispatchDragLeave'>;
  getSettings: () => Settings;
  /** Persist a settings change and reflect it in what `getSettings` returns. */
  updateSettings: (patch: Partial<Settings>) => Promise<void>;
  getVault: () => IdentityVaultData;
  /**
   * Read the vault from storage, as it is now. Asked once per action, right
   * before the rebuilt files are committed: a review can stay open for
   * minutes, and another tab may have saved identities in the meantime.
   */
  loadFreshVault: () => Promise<IdentityVaultData>;
  /** Adopt and persist the vault. Called once per action, and only after a file was rebuilt. */
  commitVault: (vault: IdentityVaultData) => Promise<void>;
  getEntityMap: () => EntityMap;
  commitEntityMap: (entityMap: EntityMap) => void;
  /** Add replacement tokens to the tab ledger and file them, as after a paste. */
  recordTokens: (tokens: readonly string[]) => void;
  getAdaptiveThresholds: () => Record<string, number>;
  addToAllowlist: (text: string) => void;
  addToBlocklist: (text: string, entityType: EntityType) => void;
  /** Replaceable in tests. */
  prepare?: (file: File) => Promise<PrepareResult>;
  detect?: DetectPiiFn;
}

type UnsupportedReason = UnsupportedFileReason | 'too-many';

/** Longer than a routine notice: this one says a file did not go where it was meant to. */
const DESTINATION_CHANGED_NOTICE_MS = 15_000;

interface Outcome {
  /** Files to hand back to the page, in the order they were attached. */
  upload: Array<{ order: number; file: File }>;
  /** Rebuilt files, kept for the download fallback. */
  sanitized: File[];
  replacedCount: number;
  /** Nothing found, by Local AI and pattern detection both. */
  cleanFull: string[];
  /** Nothing found by pattern detection; Local AI did not take part in the scan. */
  cleanPatternOnly: string[];
  /** Uploaded unchanged by the user's choice: unsupported, or "Upload original". */
  unreviewed: string[];
  notUploaded: string[];
  tokens: Set<string>;
}

/** A reviewed file and what the user approved in it, waiting to be rebuilt. */
interface ApprovedFile {
  order: number;
  file: File;
  prepared: PreparedFile;
  approvedSpans: SegmentSpan[];
}

function isExtensionReloadError(message: string): boolean {
  const normalized = message.toLowerCase();
  return normalized.includes('context invalidated') || normalized.includes('receiving end does not exist');
}

function listNames(names: readonly string[]): string {
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]} and ${names.length - 1} more`;
}

export class FileGuardFlow {
  private readonly deps: FileGuardFlowDeps;
  private readonly prepare: (file: File) => Promise<PrepareResult>;
  private readonly detect: DetectPiiFn;
  /** Actions are handled one at a time, in the order they were held. */
  private queue: Promise<void> = Promise.resolve();

  constructor(deps: FileGuardFlowDeps) {
    this.deps = deps;
    this.prepare = deps.prepare ?? prepareFile;
    this.detect = deps.detect ?? createRuntimeDetect(deps.getSettings);
  }

  /** Take over a held upload. Never rejects; a failure ends with nothing uploaded. */
  handle(held: HeldUpload): Promise<void> {
    this.queue = this.queue.then(() =>
      this.run(held).catch((error) => {
        // Reaching here is a bug in the flow itself. The files were never
        // given back, which is the safe outcome; say so rather than go quiet.
        console.error('[PG:content] File review failed:', error instanceof Error ? error.message : error);
        this.cancelDrop(held);
        showFileNotice({
          message: 'Privacy Guardrail could not review the attached file. Nothing was uploaded.',
          theme: this.deps.getSettings().theme,
        });
      }),
    );
    return this.queue;
  }

  private cancelDrop(held: HeldUpload): void {
    if (held.entry === 'drop') this.deps.interceptor.dispatchDragLeave(held.eventTarget);
  }

  private async run(held: HeldUpload): Promise<void> {
    const theme = this.deps.getSettings().theme;
    const outcome: Outcome = {
      upload: [],
      sanitized: [],
      replacedCount: 0,
      cleanFull: [],
      cleanPatternOnly: [],
      unreviewed: [],
      notUploaded: [],
      tokens: new Set(),
    };

    if (held.containsDirectory) outcome.notUploaded.push('The dropped folder');

    // --- Classify -------------------------------------------------------
    const ready: Array<{ order: number; file: File; prepared: PreparedFile }> = [];
    const images: Array<{ order: number; file: File }> = [];
    const documents: Array<{ order: number; file: File; reason: UnsupportedReason }> = [];

    for (let order = 0; order < held.files.length; order++) {
      const file = held.files[order];
      if (order >= MAX_FILE_GUARD_FILES) {
        documents.push({ order, file, reason: 'too-many' });
        continue;
      }
      let prepared: PrepareResult;
      try {
        prepared = await this.prepare(file);
      } catch {
        prepared = { kind: 'unsupported', reason: 'binary' };
      }
      if (prepared.kind === 'ready') ready.push({ order, file, prepared: prepared.file });
      else if (prepared.kind === 'image') images.push({ order, file });
      else documents.push({ order, file, reason: prepared.reason });
    }

    // --- Files that cannot be reviewed ----------------------------------
    await this.decideUnsupported('image', images, 'this file type is not reviewed yet', outcome);
    const reasons = new Set(documents.map((entry) => entry.reason));
    await this.decideUnsupported(
      'document',
      documents,
      reasons.size === 1 ? unsupportedReasonText([...reasons][0]) : 'these files cannot be reviewed',
      outcome,
    );

    // --- Scan and review, one file after another -------------------------
    // Nothing is rebuilt for good in this loop, and no copy of the vault is
    // carried from one review to the next. A review can stay open for minutes
    // while another tab saves identities; what the user approved is collected
    // here and applied further down, to the vault as it is by then.
    const approved: ApprovedFile[] = [];

    // What a rebuild would work on if it happened now: the live vault and
    // map, plus the files already approved in this action, so a later file's
    // "New identities" does not count one an earlier file will create. Reused
    // until any of its inputs is replaced; a review asks for it on every
    // change to the selection.
    let cached: { vault: IdentityVaultData | undefined; entityMap: EntityMap; mode: string; files: number; context: SanitizeContext } | null = null;
    const previewContext = (): SanitizeContext => {
      const current = this.deps.getSettings();
      const liveVault = current.identityVaultEnabled ? this.deps.getVault() : undefined;
      const liveMap = this.deps.getEntityMap();
      if (
        cached &&
        cached.vault === liveVault &&
        cached.entityMap === liveMap &&
        cached.mode === current.defaultReplacementMode &&
        cached.files === approved.length
      ) {
        return cached.context;
      }

      let context: SanitizeContext = {
        ...(liveVault ? { vault: liveVault } : {}),
        defaultMode: current.defaultReplacementMode,
        entityMap: liveMap,
      };
      for (const earlier of approved) {
        // Works on copies: the live vault and map are never written to here.
        const trial = sanitizePreparedFile(earlier.prepared, earlier.approvedSpans, context);
        if (!trial.ok) continue;
        context = {
          ...(trial.vault ? { vault: trial.vault } : {}),
          defaultMode: context.defaultMode,
          entityMap: trial.entityMap,
        };
      }
      cached = {
        vault: liveVault,
        entityMap: liveMap,
        mode: current.defaultReplacementMode,
        files: approved.length,
        context,
      };
      return context;
    };

    for (let index = 0; index < ready.length; index++) {
      const { order, file, prepared } = ready[index];
      const settings = this.deps.getSettings();

      const scanned = await this.scanWithRetry(prepared, settings);
      if (scanned === 'reload') {
        this.cancelDrop(held);
        await showFileFailureDialog({ kind: 'extension-reloaded', name: prepared.name, theme });
        return;
      }
      if (scanned === 'omit') {
        outcome.notUploaded.push(prepared.name);
        continue;
      }
      if (scanned === 'original') {
        outcome.upload.push({ order, file });
        outcome.unreviewed.push(prepared.name);
        continue;
      }

      if (scanned.spans.length === 0) {
        outcome.upload.push({ order, file });
        // "Nothing found" means less when Local AI did not take part in every
        // window of the scan; the final notice has to be able to say so.
        (scanned.nerParticipated ? outcome.cleanFull : outcome.cleanPatternOnly).push(prepared.name);
        continue;
      }

      const decision = await new FileReviewOverlay(
        {
          fileName: prepared.name,
          format: prepared.format,
          fallbackPlainText: prepared.doc.fallbackPlainText,
          ...(prepared.doc.fallbackReason ? { fallbackReason: prepared.doc.fallbackReason } : {}),
          nerParticipated: scanned.nerParticipated,
          segments: prepared.segments,
          spans: scanned.spans,
          replacementMode: settings.defaultReplacementMode,
          vaultEnabled: settings.identityVaultEnabled,
          position: { index, total: ready.length },
        },
        {
          preview: (spans): FileReviewPreview => {
            const trial = sanitizePreparedFile(prepared, spans, previewContext());
            return trial.ok
              ? {
                  ok: true,
                  filename: trial.filename,
                  newIdentities: trial.recordsCreated.length,
                  typeChanges: trial.typeChanged.length,
                  formulaGuarded: trial.formulaGuarded.length,
                }
              : {
                  ok: false,
                  reason: trial.reason,
                  filename: prepared.name,
                  newIdentities: 0,
                  typeChanges: 0,
                  formulaGuarded: 0,
                };
          },
          onAddToAllowlist: this.deps.addToAllowlist,
          onAddToBlocklist: this.deps.addToBlocklist,
        },
      ).show();

      if (decision.action === 'cancel') {
        outcome.notUploaded.push(prepared.name);
        continue;
      }
      if (decision.action === 'upload-original' || decision.spans.length === 0) {
        outcome.upload.push({ order, file });
        outcome.unreviewed.push(prepared.name);
        continue;
      }

      // A selection that cannot be applied is settled while the user is still
      // looking at this file. Nothing is kept from the attempt.
      const trial = sanitizePreparedFile(prepared, decision.spans, previewContext());
      if (!trial.ok) {
        await this.askAfterRebuildFailure({ order, file, prepared }, trial.reason, outcome);
        continue;
      }

      approved.push({ order, file, prepared, approvedSpans: decision.spans });
    }

    // --- Rebuild against the vault as it is now, and persist it -----------
    // Every review of this action is closed. From the read below to the save
    // nothing waits on the user, so what another tab saved while they were
    // reviewing is kept: an identity it added is reused if a file names the
    // same one, and a new identity is numbered after it.
    if (approved.length > 0) {
      const settings = this.deps.getSettings();
      let vault: IdentityVaultData | undefined;
      if (settings.identityVaultEnabled) {
        try {
          vault = await this.deps.loadFreshVault();
        } catch (error) {
          console.error('[PG:content] vault read failed', error instanceof Error ? error.message : error);
          this.cancelDrop(held);
          showFileNotice({
            message: 'Privacy Guardrail could not read its identity vault, so nothing was uploaded.',
            theme,
          });
          return;
        }
      }
      let entityMap = this.deps.getEntityMap();
      let rebuiltAny = false;
      const failed: Array<{ entry: ApprovedFile; reason: string }> = [];

      for (const entry of approved) {
        const sanitized = sanitizePreparedFile(entry.prepared, entry.approvedSpans, {
          ...(vault ? { vault } : {}),
          defaultMode: settings.defaultReplacementMode,
          entityMap,
        });
        if (!sanitized.ok) {
          // The vault changed under this file in a way its structure cannot
          // take. It left the vault and the map exactly as they were.
          failed.push({ entry, reason: sanitized.reason });
          continue;
        }

        // Adopt the copies this file worked on.
        if (sanitized.vault) vault = sanitized.vault;
        entityMap = sanitized.entityMap;
        rebuiltAny = true;
        const output = toOutputFile(entry.prepared, sanitized);
        outcome.upload.push({ order: entry.order, file: output });
        outcome.sanitized.push(output);
        outcome.replacedCount += sanitized.replacedCount;
        for (const token of sanitized.tokens) outcome.tokens.add(token);
      }

      if (rebuiltAny) {
        if (vault) {
          try {
            await this.deps.commitVault(vault);
          } catch (error) {
            // Without the vault the tokens in the file could never be restored.
            console.error('[PG:content] vault save failed', error instanceof Error ? error.message : error);
            this.cancelDrop(held);
            showFileNotice({
              message: 'Privacy Guardrail could not save its identity vault, so nothing was uploaded.',
              theme,
            });
            return;
          }
        }
        this.deps.commitEntityMap(entityMap);
      }

      // Asked only now, with the vault saved: a dialog left open between the
      // read and the save would be the stale snapshot all over again.
      for (const { entry, reason } of failed) {
        await this.askAfterRebuildFailure(entry, reason, outcome);
      }
    }

    await this.finish(held, outcome);
  }

  /** A file that cannot be rewritten safely: the original by explicit choice, or nothing. */
  private async askAfterRebuildFailure(
    entry: Pick<ApprovedFile, 'order' | 'file' | 'prepared'>,
    reason: string,
    outcome: Outcome,
  ): Promise<void> {
    const choice = await showFileFailureDialog({
      kind: 'rebuild-failed',
      name: entry.prepared.name,
      detail: reason,
      canUploadOriginal: true,
      theme: this.deps.getSettings().theme,
    });
    if (choice === 'upload-original') {
      outcome.upload.push({ order: entry.order, file: entry.file });
      outcome.unreviewed.push(entry.prepared.name);
    } else {
      outcome.notUploaded.push(entry.prepared.name);
    }
  }

  private async decideUnsupported(
    kind: 'image' | 'document',
    entries: ReadonlyArray<{ order: number; file: File }>,
    reason: string,
    outcome: Outcome,
  ): Promise<void> {
    if (entries.length === 0) return;

    const settings = this.deps.getSettings();
    const names = entries.map((entry) => entry.file.name);
    let behavior: UnsupportedFileBehavior =
      kind === 'image' ? settings.unsupportedImageBehavior : settings.unsupportedFileBehavior;

    if (behavior === 'ask') {
      const answer = await showUnsupportedFileDialog({ names, kind, reason, theme: settings.theme });
      behavior = answer.decision === 'upload-unreviewed' ? 'upload-unreviewed' : 'block';
      if (answer.remember) {
        await this.deps
          .updateSettings(
            kind === 'image'
              ? { unsupportedImageBehavior: behavior }
              : { unsupportedFileBehavior: behavior },
          )
          .catch(() => undefined);
      }
    }

    if (behavior === 'upload-unreviewed') {
      for (const entry of entries) outcome.upload.push(entry);
      outcome.unreviewed.push(...names);
    } else {
      outcome.notUploaded.push(...names);
    }
  }

  /**
   * Scan one file, asking again for as long as the user chooses Retry.
   * `omit` uploads nothing for this file; `original` is the user's explicit
   * "Upload original"; `reload` means the extension context is gone.
   */
  private async scanWithRetry(
    prepared: PreparedFile,
    settings: Settings,
  ): Promise<Extract<ScanDocumentResult, { status: 'ok' }> | 'omit' | 'original' | 'reload'> {
    for (;;) {
      const controller = new AbortController();
      const indicator = new ScanningIndicator(settings.theme, () => controller.abort());
      indicator.start();
      indicator.setProgress(0, 1, prepared.name);

      let result: ScanDocumentResult;
      try {
        result = await scanDocument(
          { segments: prepared.segments, format: prepared.format },
          {
            detect: this.detect,
            settings,
            adaptiveThresholds: this.deps.getAdaptiveThresholds(),
            signal: controller.signal,
            onProgress: (progress) =>
              indicator.setProgress(progress.completedWindows, progress.totalWindows, prepared.name),
          },
        );
      } finally {
        indicator.stop();
      }

      if (result.status === 'ok') return result;
      // Cancel uploads nothing, always. It does not inherit a remembered
      // "paste original" from the paste flow.
      if (result.status === 'canceled') return 'omit';
      if (isExtensionReloadError(result.error)) return 'reload';

      const choice = await showFileFailureDialog({
        kind: 'scan-failed',
        name: prepared.name,
        canUploadOriginal: true,
        theme: settings.theme,
      });
      if (choice === 'retry') continue;
      return choice === 'upload-original' ? 'original' : 'omit';
    }
  }

  /** Hand the surviving files back through one route, then look for evidence that it worked. */
  private async finish(held: HeldUpload, outcome: Outcome): Promise<void> {
    const theme = this.deps.getSettings().theme;
    const files = [...outcome.upload].sort((a, b) => a.order - b.order).map((entry) => entry.file);

    if (files.length === 0) {
      this.cancelDrop(held);
      showFileNotice({
        message:
          outcome.notUploaded.length > 0
            ? `${listNames(outcome.notUploaded)} was not uploaded.`
            : 'Nothing was uploaded.',
        theme,
      });
      return;
    }

    const saveCopies = (): void => {
      for (const file of outcome.sanitized) downloadFile(file, file.name);
    };

    const result = this.deps.interceptor.reinject(held, files);
    if (result.status === 'failed' && result.reason === 'destination-changed') {
      // The chat the files were meant for is not the one on screen any more.
      // Nothing is attached anywhere: the input a new chat offers is not a
      // stand-in for the one the user chose.
      this.cancelDrop(held);
      const names = listNames(files.map((file) => file.name));
      const hasCopy = outcome.sanitized.length > 0;
      showFileNotice({
        message: hasCopy
          ? `⚠ The chat or page changed before ${names} could be attached, so nothing was uploaded. Save the sanitized copy and attach it in the chat you meant it for.`
          : `⚠ The chat or page changed before ${names} could be attached, so nothing was uploaded. Attach it again in the chat you meant it for.`,
        ...(hasCopy
          ? {
              actionLabel: 'Save a copy',
              onAction: () => {
                saveCopies();
                // The saved copy carries the tokens; keep them restorable here.
                this.deps.recordTokens([...outcome.tokens]);
              },
            }
          : { durationMs: DESTINATION_CHANGED_NOTICE_MS }),
        theme,
      });
      return;
    }
    if (result.status === 'failed') {
      this.cancelDrop(held);
      const hasCopy = outcome.sanitized.length > 0;
      const choice = await showFileFailureDialog({
        kind: 'reinject-failed',
        name: listNames(files.map((file) => file.name)),
        detail: hasCopy
          ? 'You can save the sanitized copy and attach it yourself.'
          : 'To attach it without review, turn off document upload review in Privacy Guardrail and attach it again.',
        canSaveCopy: hasCopy,
        theme,
      });
      if (choice === 'save-copy') {
        saveCopies();
        // The saved copy carries the tokens; keep them restorable here.
        this.deps.recordTokens([...outcome.tokens]);
      }
      return;
    }

    // The tokens are on the page from this moment, whatever confirmation says.
    if (outcome.tokens.size > 0) this.deps.recordTokens([...outcome.tokens]);

    const confirmed = await this.deps.interceptor.confirmAttached(files.map((file) => file.name));
    if (!confirmed) {
      // Not seeing the name proves nothing, so this is a notice and not an
      // error — and there is no second attempt: one that follows a first
      // that did work would attach the file twice.
      showFileNotice({
        message: `Couldn’t confirm that ${listNames(files.map((file) => file.name))} was attached.`,
        ...(outcome.sanitized.length > 0
          ? { actionLabel: 'Save sanitized copy', onAction: saveCopies }
          : {}),
        theme,
      });
      return;
    }

    const parts: string[] = [];
    if (outcome.replacedCount > 0) {
      parts.push(
        `🔒 ${outcome.replacedCount} item(s) replaced in ${
          outcome.sanitized.length === 1 ? outcome.sanitized[0].name : `${outcome.sanitized.length} files`
        }`,
      );
    }
    if (outcome.cleanFull.length > 0) parts.push(`✓ No personal data found in ${listNames(outcome.cleanFull)}`);
    if (outcome.cleanPatternOnly.length > 0) {
      // Never the bare "No personal data found": only part of the check ran.
      parts.push(
        `⚠ Pattern detection found nothing in ${listNames(outcome.cleanPatternOnly)}. Local AI did not run, so names, places, and addresses were not checked`,
      );
    }
    if (outcome.unreviewed.length > 0) {
      parts.push(`⚠ ${listNames(outcome.unreviewed)} uploaded as it is, not sanitized`);
    }
    if (outcome.notUploaded.length > 0) parts.push(`${listNames(outcome.notUploaded)} not uploaded`);
    showFileNotice({ message: parts.join(' · '), theme });
  }
}
