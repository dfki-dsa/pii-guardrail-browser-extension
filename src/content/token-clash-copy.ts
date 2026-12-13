/**
 * What the user is told when a paste is held back for a replacement clash
 * (see `token-clash.ts`). Kept apart from the check itself so that what only
 * shows the message does not load the anonymiser.
 */

/** How long a notice about a held-back paste stays: it has to be read. */
export const PASTE_CLASH_VISIBLE_MS = 12_000;

const CLASH_REASON =
  'This tab already uses one of the replacements for a different value, so a reply could be restored to the wrong one.';

/** Shown when a paste was held back and nothing went into the message box. */
export const PASTE_CLASH_NOTHING_PASTED = `⚠ Nothing was pasted. ${CLASH_REASON} Paste it in a chat in a new tab.`;

/** Shown when a reviewed selection could not replace what auto-mode had put in. */
export const PASTE_CLASH_LEFT_AS_IS = `⚠ The message box was left as it is. ${CLASH_REASON} Paste it in a chat in a new tab.`;
