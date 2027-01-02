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
import { clashingTokens } from './token-clash';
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
  alignSpansToOcrWords,
  createRuntimeDetect,
  prepareFile,
  redactPreparedImage,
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
  interceptor: Pick<FileUploadInterceptor, 'reinject' | 'confirmAttached' | 'endPageDrag'>;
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
  /**
   * Adopt and persist the vault, and only after a file was rebuilt.
   * `expectedBase` is the vault the rebuild started from. An implementation
   * that can tell storage has moved on since answers `committed: false` with
   * what storage holds now, and writes nothing; the files are then rebuilt on
   * that vault and the commit is tried again. Resolving with nothing means
   * the vault was saved.
   */
  commitVault: (
    vault: IdentityVaultData,
    expectedBase?: IdentityVaultData,
  ) => Promise<void | { committed: true; vault?: IdentityVaultData } | { committed: false; currentVault: IdentityVaultData }>;
  /**
   * Run something that shows a dialog once no other dialog of the extension
   * is open, and keep others waiting until it is answered. Without it every
   * dialog opens at once, as in tests that have nothing else on the page.
   */
  withModalTurn?: <T>(show: () => Promise<T>) => Promise<T>;
  getEntityMap: () => EntityMap;
  commitEntityMap: (entityMap: EntityMap) => void;
  /** Add replacement tokens to the tab ledger and file them, as after a paste. */
  recordTokens: (tokens: readonly string[]) => void;
  /**
   * What this page session put `token` into the page for, when it has: the
   * tab ledger's answer. It can differ from the vault's. Two tabs can issue
   * the same token to different values, the vault keeps one of them, and the
   * other tab's text is already on its page.
   */
  emittedOriginal?: (token: string) => string | undefined;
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
  /** Office documents handed back as the text they were converted to. */
  converted: string[];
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

/**
 * A rebuilt file that must not go to this page: one of its replacements
 * already stands for a different value here.
 */
interface ClashedFile {
  entry: ApprovedFile;
  /** The rebuilt file, correct by the vault, for the user to attach elsewhere. */
  file: File;
  tokens: string[];
}

/** A rebuilt file that may go to the page, and what it would put there. */
interface RebuiltFile {
  entry: ApprovedFile;
  file: File;
  replacedCount: number;
  /** Each replacement in the file, with the value it stands for. */
  meanings: Map<string, string>;
}

/** One attempt at rebuilding the approved files of an action. */
interface FileRebuild {
  /** The vault with this attempt's records in it; undefined with the vault off. */
  vault: IdentityVaultData | undefined;
  entityMap: EntityMap;
  outputs: RebuiltFile[];
  failed: Array<{ entry: ApprovedFile; reason: string }>;
  clashed: ClashedFile[];
}

/** How often the files are rebuilt on a newer vault before giving up. */
const MAX_VAULT_COMMIT_ATTEMPTS = 8;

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
  private readonly withModalTurn: <T>(show: () => Promise<T>) => Promise<T>;
  /** Actions are handled one at a time, in the order they were held. */
  private queue: Promise<void> = Promise.resolve();

  constructor(deps: FileGuardFlowDeps) {
    this.deps = deps;
    this.withModalTurn = deps.withModalTurn ?? ((show) => show());
    this.prepare = deps.prepare ?? prepareFile;
    this.detect = deps.detect ?? createRuntimeDetect(deps.getSettings);
  }

  /** Take over a held upload. Never rejects; a failure ends with nothing uploaded. */
  handle(held: HeldUpload): Promise<void> {
    // The drop was kept from the page, so the page never saw the drag end and
    // its drop zone ("Add anything") would stay drawn over the review. It is
    // told now, once, before anything else happens to the files.
    if (held.entry === 'drop') this.deps.interceptor.endPageDrag(held.eventTarget);
    this.queue = this.queue.then(() =>
      this.run(held).catch((error) => {
        // Reaching here is a bug in the flow itself. The files were never
        // given back, which is the safe outcome; say so rather than go quiet.
        console.error('[PG:content] File review failed:', error instanceof Error ? error.message : error);
        showFileNotice({
          message: 'Privacy Guardrail could not review the attached file. Nothing was uploaded.',
          theme: this.deps.getSettings().theme,
        });
      }),
    );
    return this.queue;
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
      converted: [],
      notUploaded: [],
      tokens: new Set(),
    };

    if (held.containsDirectory) outcome.notUploaded.push('The dropped folder');

    // --- Classify -------------------------------------------------------
    const ready: Array<{ order: number; file: File; prepared: PreparedFile }> = [];
    const images: Array<{ order: number; file: File }> = [];
    const documents: Array<{ order: number; file: File; reason: UnsupportedReason }> = [];

    let prepareCanceled = false;
    const prepareIndicator =
      held.files.length > 0
        ? new ScanningIndicator(theme, () => {
            prepareCanceled = true;
          })
        : null;
    if (prepareIndicator) prepareIndicator.start();
    try {
      const totalToRead = Math.min(held.files.length, MAX_FILE_GUARD_FILES);
      for (let order = 0; order < held.files.length; order++) {
        if (prepareCanceled) break;
        const file = held.files[order];
        if (order >= MAX_FILE_GUARD_FILES) {
          documents.push({ order, file, reason: 'too-many' });
          continue;
        }
        prepareIndicator?.setStatus(
          totalToRead > 1 ? `Reading ${file.name} (${order + 1} of ${totalToRead})` : `Reading ${file.name}`,
        );
        let prepared: PrepareResult;
        try {
          prepared = await this.prepare(file);
        } catch {
          prepared = { kind: 'unsupported', reason: 'binary' };
        }
        if (prepareCanceled) break;
        if (prepared.kind === 'ready') ready.push({ order, file, prepared: prepared.file });
        else if (prepared.kind === 'image') images.push({ order, file });
        else documents.push({ order, file, reason: prepared.reason });
      }
    } finally {
      prepareIndicator?.stop();
    }
    if (prepareCanceled) {
      outcome.notUploaded = [
        ...(held.containsDirectory ? ['The dropped folder'] : []),
        ...held.files.map((file) => file.name),
      ];
      await this.finish(held, outcome);
      return;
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
        await this.withModalTurn(() =>
          showFileFailureDialog({ kind: 'extension-reloaded', name: prepared.name, theme }),
        );
        return;
      }
      if (scanned === 'omit') {
        outcome.notUploaded.push(prepared.name);
        continue;
      }
      if (scanned === 'original') {
        outcome.upload.push({ order, file });
        outcome.unreviewed.push(file.name);
        continue;
      }

      // A converted Office/PDF document or OCR-scanned image is always reviewed,
      // even with nothing found: OCR can miss handwriting or non-text details.
      if (scanned.spans.length === 0 && !prepared.convertedFrom && !prepared.imageOcr) {
        const cleanFile = prepared.officeRewrite
          ? toOutputFile(prepared, { bytes: prepared.officeRewrite.rebuild([]), filename: prepared.name })
          : file;
        outcome.upload.push({ order, file: cleanFile });
        // "Nothing found" means less when Local AI did not take part in every
        // window of the scan; the final notice has to be able to say so.
        (scanned.nerParticipated ? outcome.cleanFull : outcome.cleanPatternOnly).push(prepared.name);
        continue;
      }

      const reviewSpans = alignSpansToOcrWords(prepared, scanned.spans);
      const overlay = new FileReviewOverlay(
        {
          fileName: prepared.name,
          format: prepared.format,
          fallbackPlainText: prepared.doc.fallbackPlainText,
          ...(prepared.doc.fallbackReason ? { fallbackReason: prepared.doc.fallbackReason } : {}),
          ...(prepared.convertedFrom ? { convertedFrom: prepared.convertedFrom } : {}),
          ...(prepared.officeRewrite ? { rewrittenInPlace: prepared.officeRewrite.sourceFormat } : {}),
          ...(prepared.imageOcr ? { imageOcr: true } : {}),
          nerParticipated: scanned.nerParticipated,
          segments: prepared.segments,
          spans: reviewSpans,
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
      );
      // Not on top of a paste review that is still open, and not under one.
      const decision = await this.withModalTurn(() => overlay.show());

      if (decision.action === 'cancel') {
        outcome.notUploaded.push(prepared.name);
        continue;
      }
      // Nothing selected in a converted or in-place rewritten Office document
      // still sends the rebuilt copy (with metadata stripped), never the original,
      // unless the user explicitly chose "Upload original".
      if (
        decision.action === 'upload-original' ||
        (decision.spans.length === 0 && !prepared.convertedFrom && !prepared.officeRewrite && !prepared.imageOcr)
      ) {
        outcome.upload.push({ order, file });
        outcome.unreviewed.push(file.name);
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
      const vaultSaveFailed = (): void => {
        showFileNotice({
          message: 'Privacy Guardrail could not save its identity vault, so nothing was uploaded.',
          theme,
        });
      };

      let baseVault: IdentityVaultData | undefined;
      if (settings.identityVaultEnabled) {
        try {
          baseVault = await this.deps.loadFreshVault();
        } catch (error) {
          console.error('[PG:content] vault read failed', error instanceof Error ? error.message : error);
          showFileNotice({
            message: 'Privacy Guardrail could not read its identity vault, so nothing was uploaded.',
            theme,
          });
          return;
        }
      }

      // Reading the vault and saving it are two steps, and another tab can
      // save between them. The save says which vault the files were rebuilt
      // on; when storage has moved on it is refused, and every approved file
      // is rebuilt from scratch on what storage holds now. Nothing from a
      // refused attempt is kept: its placeholders may belong to someone else.
      let committed: FileRebuild | null = null;
      for (let attempt = 1; attempt <= MAX_VAULT_COMMIT_ATTEMPTS; attempt++) {
        const rebuild = this.rebuildApproved(approved, baseVault, settings.defaultReplacementMode);

        // A file held back for a clash is still offered as a copy to save,
        // and its placeholders have to be in the vault for that copy to be
        // restorable. A file with nothing replaced, such as a converted
        // document with nothing found, put nothing in the vault.
        const replaced = rebuild.outputs.some((output) => output.replacedCount > 0) || rebuild.clashed.length > 0;
        if (!replaced || !rebuild.vault) {
          committed = rebuild;
          break;
        }

        let result: Awaited<ReturnType<FileGuardFlowDeps['commitVault']>>;
        try {
          result = await this.deps.commitVault(rebuild.vault, baseVault);
        } catch (error) {
          // Without the vault the tokens in the file could never be restored.
          console.error('[PG:content] vault save failed', error instanceof Error ? error.message : error);
          vaultSaveFailed();
          return;
        }
        if (result && typeof result === 'object' && result.committed === false) {
          baseVault = result.currentVault;
          continue;
        }
        committed = rebuild;
        break;
      }

      if (!committed) {
        // Storage kept changing under every attempt. Uploading a file whose
        // placeholders were never saved would make it impossible to restore.
        console.error('[PG:content] vault save failed: storage changed during every attempt');
        vaultSaveFailed();
        return;
      }

      // The clash check ran before the save, and the save waited on storage.
      // A paste confirmed in that time numbered its identities from the vault
      // this page held then, so it can have put a token into the page that
      // the save has just given to a value in one of these files. The check
      // is made again on the page as it is now, and nothing waits between it
      // and the mappings going into the live map.
      const cleared: RebuiltFile[] = [];
      for (const output of committed.outputs) {
        const clashing = this.clashingTokens(output.meanings);
        if (clashing.length > 0) committed.clashed.push({ entry: output.entry, file: output.file, tokens: clashing });
        else cleared.push(output);
      }

      // The rebuild worked on a copy of the conversation map taken before
      // the vault was saved. A paste confirmed during that save, or a
      // conversation loaded, changed the live map since: the mappings of
      // the files that are going to the page are added to it, rather than
      // the old copy put back. A file held back adds nothing.
      const mappings: Record<string, string> = {};
      for (const output of cleared) {
        for (const [token, original] of output.meanings) mappings[token] = original;
      }
      if (Object.keys(mappings).length > 0) {
        const live = this.deps.getEntityMap();
        live.adoptMissing(new EntityMap(mappings));
        this.deps.commitEntityMap(live);
      }
      for (const output of cleared) {
        let uploadFile = output.file;
        if (output.entry.prepared.imageOcr) {
          const redacted = await redactPreparedImage(
            output.entry.prepared,
            output.entry.approvedSpans,
            undefined,
            output.file.name,
          );
          if (!redacted.ok) {
            committed.failed.push({ entry: output.entry, reason: redacted.reason });
            continue;
          }
          uploadFile = toOutputFile(output.entry.prepared, redacted);
        }
        outcome.upload.push({ order: output.entry.order, file: uploadFile });
        outcome.sanitized.push(uploadFile);
        outcome.replacedCount += output.replacedCount;
        for (const token of output.meanings.keys()) outcome.tokens.add(token);
        const source = output.entry.prepared.convertedFrom?.sourceName;
        if (source) outcome.converted.push(`${source} as ${uploadFile.name}`);
      }

      // Asked only now, with the vault saved: a dialog left open between the
      // read and the save would be the stale snapshot all over again.
      for (const { entry, reason } of committed.failed) {
        await this.askAfterRebuildFailure(entry, reason, outcome);
      }
      for (const clash of committed.clashed) {
        if (clash.entry.prepared.imageOcr) {
          const redacted = await redactPreparedImage(
            clash.entry.prepared,
            clash.entry.approvedSpans,
            undefined,
            clash.file.name,
          );
          if (!redacted.ok) {
            await this.askAfterRebuildFailure(clash.entry, redacted.reason, outcome);
            continue;
          }
          clash.file = toOutputFile(clash.entry.prepared, redacted);
        }
        await this.askAfterTokenClash(clash, outcome);
      }
    }

    await this.finish(held, outcome);
  }

  /**
   * Rebuild every approved file on `baseVault` and the conversation map as
   * they are now. Works on copies throughout and returns what it made; the
   * caller keeps it only if the vault it produced could be saved.
   */
  private rebuildApproved(
    approved: readonly ApprovedFile[],
    baseVault: IdentityVaultData | undefined,
    defaultMode: Settings['defaultReplacementMode'],
  ): FileRebuild {
    const rebuild: FileRebuild = {
      vault: baseVault,
      entityMap: this.deps.getEntityMap(),
      outputs: [],
      failed: [],
      clashed: [],
    };

    for (const entry of approved) {
      const sanitized = sanitizePreparedFile(entry.prepared, entry.approvedSpans, {
        ...(rebuild.vault ? { vault: rebuild.vault } : {}),
        defaultMode,
        entityMap: rebuild.entityMap,
      });
      if (!sanitized.ok) {
        // The vault changed under this file in a way its structure cannot
        // take. It left the vault and the map exactly as they were.
        rebuild.failed.push({ entry, reason: sanitized.reason });
        continue;
      }

      const meanings = this.tokenMeanings(sanitized);
      const clashing = this.clashingTokens(meanings);
      if (clashing.length > 0) {
        // The file is right by the vault and wrong for this page. Its records
        // stay in the vault, so the copy offered for saving can be restored;
        // its mappings stay out of the conversation map, which keeps what the
        // page's own text means.
        if (sanitized.vault) rebuild.vault = sanitized.vault;
        rebuild.clashed.push({ entry, file: toOutputFile(entry.prepared, sanitized), tokens: clashing });
        continue;
      }

      // Adopt the copies this file worked on.
      if (sanitized.vault) rebuild.vault = sanitized.vault;
      rebuild.entityMap = sanitized.entityMap;
      rebuild.outputs.push({
        entry,
        file: toOutputFile(entry.prepared, sanitized),
        replacedCount: sanitized.replacedCount,
        meanings,
      });
    }
    return rebuild;
  }

  /**
   * What each replacement in a rebuilt file stands for. The vault says what
   * the file means by a token; without a vault the file's own map does.
   */
  private tokenMeanings(sanitized: Extract<ReturnType<typeof sanitizePreparedFile>, { ok: true }>): Map<string, string> {
    const meanings = new Map<string, string>();
    for (const token of sanitized.tokens) {
      const record = sanitized.vault?.records.find(
        (candidate) => candidate.placeholder === token || candidate.syntheticValue === token,
      );
      const meaning = record?.originalText ?? sanitized.entityMap.getOriginal(token);
      if (meaning !== undefined) meanings.set(token, meaning);
    }
    return meanings;
  }

  /**
   * The replacements of a rebuilt file that already mean something else on
   * this page.
   *
   * A token has one meaning in the vault. This tab can hold another: it and a
   * second tab issued the same token to different values, the vault kept the
   * other tab's, and this tab's text was already on the page. A file naming
   * the other tab's value is then rebuilt with that token, correctly by the
   * vault. On this page the token would stand for two values at once, and
   * whichever the page kept, a reply about one of them would be restored to
   * the other.
   *
   * Asked of the page as it is at the moment of the call: once when a file is
   * rebuilt, and again after the vault save, during which a paste can land.
   */
  private clashingTokens(meanings: ReadonlyMap<string, string>): string[] {
    const live = this.deps.getEntityMap();
    return clashingTokens(meanings, (token) => [this.deps.emittedOriginal?.(token), live.getOriginal(token)]);
  }

  /**
   * A file whose replacements clash with this page's: nothing is uploaded,
   * not even by choice of the original here, and the rebuilt copy is offered
   * for saving. Its tokens are not recorded for this page: recording them is
   * what would make the page's own text restore to the wrong value.
   */
  private async askAfterTokenClash(clash: ClashedFile, outcome: Outcome): Promise<void> {
    const placeholders = clash.tokens.filter((token) => /^\[[A-Z_]+_\d+\]$/.test(token));
    const choice = await this.withModalTurn(() =>
      showFileFailureDialog({
        kind: 'token-clash',
        name: clash.entry.prepared.name,
        detail: `${
          placeholders.length > 0 ? `Affected: ${placeholders.join(', ')}. ` : ''
        }Save the sanitized copy and attach it in a chat in a new tab.`,
        canSaveCopy: true,
        theme: this.deps.getSettings().theme,
      }),
    );
    if (choice === 'save-copy') downloadFile(clash.file, clash.file.name);
    outcome.notUploaded.push(clash.entry.prepared.name);
  }

  /** A file that cannot be rewritten safely: the original by explicit choice, or nothing. */
  private async askAfterRebuildFailure(
    entry: Pick<ApprovedFile, 'order' | 'file' | 'prepared'>,
    reason: string,
    outcome: Outcome,
  ): Promise<void> {
    const choice = await this.withModalTurn(() =>
      showFileFailureDialog({
        kind: 'rebuild-failed',
        name: entry.prepared.name,
        detail: reason,
        canUploadOriginal: true,
        theme: this.deps.getSettings().theme,
      }),
    );
    if (choice === 'upload-original') {
      outcome.upload.push({ order: entry.order, file: entry.file });
      outcome.unreviewed.push(entry.file.name);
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
      const answer = await this.withModalTurn(() =>
        showUnsupportedFileDialog({ names, kind, reason, theme: settings.theme }),
      );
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

      const choice = await this.withModalTurn(() =>
        showFileFailureDialog({
          kind: 'scan-failed',
          name: prepared.name,
          canUploadOriginal: true,
          theme: settings.theme,
        }),
      );
      if (choice === 'retry') continue;
      return choice === 'upload-original' ? 'original' : 'omit';
    }
  }

  /** Hand the surviving files back through one route, then look for evidence that it worked. */
  private async finish(held: HeldUpload, outcome: Outcome): Promise<void> {
    const theme = this.deps.getSettings().theme;
    const files = [...outcome.upload].sort((a, b) => a.order - b.order).map((entry) => entry.file);

    if (files.length === 0) {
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
      const hasCopy = outcome.sanitized.length > 0;
      const choice = await this.withModalTurn(() =>
        showFileFailureDialog({
          kind: 'reinject-failed',
          name: listNames(files.map((file) => file.name)),
          detail: hasCopy
            ? 'You can save the sanitized copy and attach it yourself.'
            : 'To attach it without review, turn off document upload review in Privacy Guardrail and attach it again.',
          canSaveCopy: hasCopy,
          theme,
        }),
      );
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
    if (outcome.converted.length > 0) {
      // Converted, not redacted: the document's formatting and metadata are not in what went up.
      parts.push(`📄 ${listNames(outcome.converted)} converted to text; formatting not kept`);
    }
    if (outcome.unreviewed.length > 0) {
      parts.push(`⚠ ${listNames(outcome.unreviewed)} uploaded as it is, not sanitized`);
    }
    if (outcome.notUploaded.length > 0) parts.push(`${listNames(outcome.notUploaded)} not uploaded`);
    showFileNotice({ message: parts.join(' · '), theme });
  }
}
