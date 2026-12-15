/**
 * Privacy Guardrail — replacement clashes
 *
 * A replacement token has one meaning in the vault. A tab can hold another:
 * it and a second tab issued the same token to different values, the vault
 * kept the other tab's, and this tab's text was already on its page. Putting
 * the token into this page again for the vault's value would make it stand
 * for two values at once, and whichever the page then kept, a reply about one
 * of them would be restored to the other.
 *
 * Both ways a replacement reaches the page — a paste and a reviewed file —
 * ask here first, and neither goes ahead on a clash.
 */

import { anonymizeWithVault } from '../shared/anonymizer';
import { EntityMap } from '../shared/entity-map';
import {
  activeReplacement,
  cloneVaultData,
  normalizeKey,
  type IdentityVaultData,
  type ReplacementMode,
} from '../shared/identity-vault';
import type { PiiSpan } from '../shared/message-types';

/**
 * The tokens of `meanings` (token to the value it would stand for) that
 * already stand for something else on this page. `here` answers what the page
 * holds for a token, from every place that knows: the tab ledger and the live
 * conversation map. Values are compared the way the vault tells identities
 * apart, so the same value in another case is no clash.
 */
export function clashingTokens(
  meanings: ReadonlyMap<string, string>,
  here: (token: string) => ReadonlyArray<string | undefined>,
): string[] {
  const clashing: string[] = [];
  for (const [token, meaning] of meanings) {
    const key = normalizeKey(meaning);
    if (here(token).some((original) => original !== undefined && normalizeKey(original) !== key)) {
      clashing.push(token);
    }
  }
  return clashing;
}

/**
 * What a paste would put into the page with the vault on: each replacement
 * with the value it stands for. Worked out on copies; the vault and the
 * conversation map are left as they are.
 */
export function vaultReplacementMeanings(
  originalText: string,
  spans: PiiSpan[],
  vault: IdentityVaultData,
  defaultMode: ReplacementMode,
): Map<string, string> {
  const trial = anonymizeWithVault(originalText, spans, cloneVaultData(vault), defaultMode, new EntityMap());
  const meanings = new Map<string, string>();
  for (const record of trial.recordsTouched) {
    meanings.set(activeReplacement(record, defaultMode), record.originalText);
  }
  return meanings;
}
