/**
 * Privacy Guardrail — saving a sanitized file from the options page
 *
 * What happens after "Download sanitized file" is pressed in the standalone
 * sanitizer. It is not instant: the identity vault is read from storage and
 * written back before the file is, and in that time the user can press the
 * button again, close the review, or choose another file.
 *
 * So every save belongs to one review, and a save that outlives its review
 * does nothing further: no download, no status line, and above all no closing
 * of whatever review is open by then. Kept apart from the Svelte card so this
 * can be tested without one.
 */

import { EntityMap } from '../shared/entity-map';
import type { SegmentSpan } from '../shared/file-formats';
import {
  redactPreparedImage,
  sanitizePreparedFile,
  type PreparedFile,
  type SanitizedFile,
} from '../shared/file-review/file-pipeline';
import type {
  IdentityVaultData,
  VaultTransactionResult,
  VaultTransactionStep,
} from '../shared/identity-vault';
import type { Settings } from '../shared/message-types';
import type { FileReviewHandle } from '../ui/file-review-overlay/file-review-view';

export interface SanitizerSaveDeps {
  /** Whether cross-session memory is on, asked when the save starts. */
  vaultEnabled: () => boolean;
  /** `OptionsModel.transactVault`: change the stored vault without overwriting anyone. */
  transactVault: <T>(
    apply: (latest: IdentityVaultData) => VaultTransactionStep<T>,
  ) => Promise<VaultTransactionResult<T>>;
  download: (file: Blob, filename: string) => void;
  say: (text: string, tone?: 'info' | 'error') => void;
  /** Take the review off the page. Expected to call `invalidate()`. */
  closeReview: () => void;
}

export interface SanitizerSaver {
  /**
   * The review on screen is gone or about to be replaced. Any save still
   * under way for it is abandoned where it stands.
   */
  invalidate(): void;
  /** The card is being removed. Nothing is done after this. */
  destroy(): void;
  /** The review that confirmations now come from. */
  attach(handle: Pick<FileReviewHandle, 'setBusy'> | null): void;
  /** The map files sanitized in this visit share, for a review's dry runs. */
  entityMap(): EntityMap;
  /** Rebuild `prepared` with `spans` replaced, save the vault, then the file. */
  confirm(prepared: PreparedFile, spans: readonly SegmentSpan[], settings: Settings): Promise<void>;
}

type Rebuilt = Extract<SanitizedFile, { ok: true }>;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createSanitizerSaver(deps: SanitizerSaveDeps): SanitizerSaver {
  /** Moves on whenever the review on screen is closed or replaced. */
  let reviewToken = 0;
  let destroyed = false;
  /** The review a save is running for, if one is. */
  let savingToken: number | null = null;
  let activeHandle: Pick<FileReviewHandle, 'setBusy'> | null = null;
  // With cross-session memory off there is no vault to number against; one
  // map per visit keeps tokens consistent across the files sanitized here.
  let sessionMap = new EntityMap();

  async function confirm(
    prepared: PreparedFile,
    spans: readonly SegmentSpan[],
    settings: Settings,
  ): Promise<void> {
    const token = reviewToken;
    // A second click while the first is still being saved.
    if (destroyed || savingToken === token) return;
    // A converted document, in-place Office rewrite, or OCR image is worth
    // saving with nothing replaced (converted text or EXIF/metadata-stripped copy).
    if (spans.length === 0 && !prepared.convertedFrom && !prepared.officeRewrite && !prepared.imageOcr) {
      deps.say('Nothing was selected, so there is nothing to replace.');
      return;
    }

    /** Still the review this save was started from, and still on the page. */
    const current = (): boolean => token === reviewToken && !destroyed;
    const handle = activeHandle;
    savingToken = token;
    handle?.setBusy(true);

    try {
      // For OCR images, render the redacted PNG before touching the vault or
      // sessionMap so a render failure or mid-render close leaves no orphaned
      // filename identities behind.
      let redactedImage: { bytes: Uint8Array; mimeType: 'image/png'; replacedCount: number } | null = null;
      if (prepared.imageOcr) {
        const rendered = await redactPreparedImage(prepared, spans);
        if (!current()) return;
        if (!rendered.ok) {
          deps.say(`${prepared.name} could not be redacted: ${rendered.reason}`, 'error');
          return;
        }
        redactedImage = rendered;
      }

      let rebuilt: Rebuilt;

      const needsVault =
        deps.vaultEnabled() &&
        (prepared.imageOcr
          ? prepared.filenameSegmentIndex !== null &&
            spans.some((span) => span.segmentIndex === prepared.filenameSegmentIndex)
          : spans.length > 0);

      if (needsVault) {
        // Rebuilt inside the transaction: on the vault as storage holds it,
        // and again on a newer one if another tab saved identities between
        // the read and the write. The placeholders in the file that is
        // downloaded are the ones that were saved.
        const outcome = await deps.transactVault<SanitizedFile | null>((latest) => {
          // Closed or replaced while the vault was being read: write nothing.
          if (!current()) return { ok: false, value: null };
          const result = sanitizePreparedFile(prepared, spans, {
            vault: latest,
            defaultMode: settings.defaultReplacementMode,
            entityMap: sessionMap,
          });
          return result.ok && result.vault
            ? { ok: true, vault: result.vault, value: result }
            : { ok: false, value: result };
        });

        // Closed or replaced while the vault was being written. The vault
        // has the records; the file is not saved and nothing on the page,
        // least of all a newer review, is touched.
        if (!current()) return;
        const result = outcome.value;
        if (result === null) return;
        if (!result.ok) {
          deps.say(`${prepared.name} could not be rewritten safely: ${result.reason}`, 'error');
          return;
        }
        if (!outcome.committed) {
          // The tokens in the file would not be in the vault: unrestorable.
          deps.say(
            'The identity vault kept changing while it was being saved, so no file was written. Try again.',
            'error',
          );
          return;
        }
        rebuilt = result;
      } else {
        const result = sanitizePreparedFile(prepared, spans, {
          defaultMode: settings.defaultReplacementMode,
          entityMap: sessionMap,
        });
        if (!result.ok) {
          deps.say(`${prepared.name} could not be rewritten safely: ${result.reason}`, 'error');
          return;
        }
        rebuilt = result;
      }

      sessionMap = rebuilt.entityMap;

      if (redactedImage) {
        deps.download(new Blob([redactedImage.bytes as BlobPart], { type: redactedImage.mimeType }), rebuilt.filename);
        deps.closeReview();
        deps.say(
          `Saved ${rebuilt.filename} with ${redactedImage.replacedCount} ${redactedImage.replacedCount === 1 ? 'item' : 'items'} covered (EXIF metadata removed).`,
        );
        return;
      }

      deps.download(new Blob([rebuilt.bytes as BlobPart], { type: prepared.mimeType }), rebuilt.filename);
      deps.closeReview();
      const from = prepared.convertedFrom ? `, converted from ${prepared.convertedFrom.sourceName}` : '';
      deps.say(
        `Saved ${rebuilt.filename} with ${rebuilt.replacedCount} ${rebuilt.replacedCount === 1 ? 'item' : 'items'} replaced${from}.`,
      );
    } catch (error) {
      if (current()) {
        deps.say(`The identity vault could not be saved, so no file was written: ${errorText(error)}`, 'error');
      }
    } finally {
      if (savingToken === token) savingToken = null;
      // Same review, still open: something went wrong and it can be retried.
      if (current()) handle?.setBusy(false);
    }
  }

  return {
    invalidate: () => {
      reviewToken += 1;
      activeHandle = null;
    },
    destroy: () => {
      destroyed = true;
      reviewToken += 1;
      activeHandle = null;
    },
    attach: (handle) => {
      activeHandle = handle;
    },
    entityMap: () => sessionMap,
    confirm,
  };
}
