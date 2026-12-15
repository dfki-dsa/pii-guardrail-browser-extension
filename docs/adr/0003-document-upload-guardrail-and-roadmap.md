# ADR-0003: Experimental document-upload guardrail, and the roadmap beyond text files

**Status:** Accepted (2026-12-01) — Open-question recommendations adopted for Phase 1 & Phase 1.5
**Date:** 2026-12-01
**Deciders:** Siddharth Saraswat (project owner)

## Evidence status

This ADR separates three kinds of statement, and marks the second and third where they occur.

| Kind | Meaning |
|---|---|
| **Verified** | Read in the repository on the date above; cited as `path:line`. |
| **Unverified (site)** | How `chatgpt.com`, `claude.ai` and `gemini.google.com` wire their upload controls today. Stated from general knowledge of how such apps are built. Nothing here was checked against a live page; Phase 0 exists to check it. |
| **Estimate** | Performance and size numbers. None were measured for this ADR. |

New file, type and setting names in this document are proposals. Nothing named as new exists yet.

## Context

Privacy Guardrail reviews **pasted text** and nothing else. The threat model lists "clipboard text being pasted
into supported chat inputs" as the asset it handles (`docs/security/threat-model.md:9`), and the code agrees:

- `PasteInterceptor` listens for `paste` on `window` in the capture phase (`src/content/paste-interceptor.ts:112`)
  and reads only `clipboardData.getData('text/plain')` (`:176`). A paste that carries files and no text returns
  at `:177` and reaches the page untouched.
- No code in `src/content/` listens for `change`, `input` or `drop`, and nothing reads `DataTransfer.files` or
  `input.files`. The only `<input type="file">` in `src/` is the vault import on the options page
  (`src/options/components/VaultCard.svelte:194`).

A user who pastes a paragraph is reviewed; the same user who attaches the document that paragraph came from is
not. The goal is to close that gap for document uploads on the four supported hosts
(`manifest.json:11-16`), on-device, without new permissions, starting with text formats.

### What already exists and constrains the design

| Fact (verified) | Where | Consequence for files |
|---|---|---|
| Detection is one request, one response: `DETECT_PII { text, requestId, config }` → `PII_RESULT { spans }`, content script → service worker → offscreen document | `src/shared/message-types.ts:131-164`, `src/background/service-worker.ts:449-480`, `src/offscreen/offscreen.ts:62-103` | No progress, no partial results. The text is serialized twice on the way in. |
| There is no cap on `text` length. `MAX_TEXT_LENGTH = 5000` is only the default character window of the fallback chunker | `src/shared/constants.ts:16`, `src/offscreen/ner-provider.ts:458`, `:1473` | A file-sized request is accepted today; nothing bounds its cost. |
| NER chunks by tokens: 480 per chunk, 64 overlap, overlapping spans merged; chunks run one after another | `ner-provider.ts:178-179`, `:556-617`, `:673`, `:1500-1546` | Long input already works for correctness. Time grows linearly with length. |
| Cancellation exists end to end; if the offscreen document does not answer within 500 ms it is closed | `paste-interceptor.ts:125-141`, `offscreen.ts:38-50`, `service-worker.ts:249-266` | Reusable as is. |
| **A failed detection is reported as "no spans".** The offscreen `catch` answers `spans: []`; the service worker does the same with an extra `error` field; the paste path then calls `onNoPii` and shows "✓ No personal data found" | `offscreen.ts:96-100`, `service-worker.ts:473-477`, `paste-interceptor.ts:261-271`, `content-script.ts:931-936` | A file flow built on this would upload an unscanned file and call it clean. Must not be inherited. |
| A failed NER provider degrades silently to regex-only for that request | `src/offscreen/detection.ts:236-247`, `:263` | Same: "scanned" must say what scanned it. |
| Spans are UTF-8 **byte** offsets; converting one to a string index walks the text from the start. The review filters do the same per span or per match | `src/shared/text-offsets.ts:7-31`, `src/shared/anonymizer.ts:118-119`, `src/content/review-spans.ts:15`, `src/shared/feedback.ts:73-78` | Filtering and replacing k spans in one n-character string costs O(n·k). Fine for a paste, not for a megabyte. |
| NER joins same-type tokens into one span only across a gap of at most 3 characters drawn from space, tab and `._@:/+-`. The regex recognizers allow one `\s` (newline and tab included), `-` or `.` between digit groups | `src/offscreen/ner-provider.ts:1092-1097`, `:1336`, `crate/src/regex_recognizers.rs:23-29`, `:38`, `:46` | Decides which separators may sit between cells in the text sent for detection. See "Projection separators". |
| The review overlay renders the whole input as highlighted HTML, adds a manual span at the first occurrence only, and confirms on a global Enter | `src/ui/overlay/overlay-model.ts:322-365`, `:237-239`, `src/ui/overlay/overlay.ts:126-137` | Built for a paste-sized text. |
| The vault makes every token globally unambiguous; conversation records hold tokens only; tokens are filed under the URL where they are **observed rendered in the transcript** | `docs/adr/0001-conversation-scope-from-evidence.md`, `src/content/conversation-filing.ts:84-113`, `src/content/transcript-scan.ts:79-88` | Tokens inside an uploaded file are not rendered in the transcript. See "Conversation scope". |
| A main-world content script already ships, and its patch never blocks the page | `manifest.json:34-46`, `src/content/clipboard-interceptor-page.ts:1-19` | A main-world observer needs no manifest change. |
| The permission audit pins `permissions`, `host_permissions`, and the `matches` of every content script and web-accessible resource | `scripts/check-extension-permissions.js:4-11`, `:27-57` | No new permission, host or frame origin is available to any phase without changing the audit. |
| The privacy-boundary check rejects `fetch(`, `XMLHttpRequest`, `WebSocket` and friends anywhere under `src/` | `scripts/check-privacy-boundary.js:6-14` | Interception at the network layer is ruled out by tooling as well as by intent. |

## Decision

Add a **document-upload guardrail** as an opt-in Experimental feature, built in phases. Phase 1 covers `.txt`,
`.md`, `.csv` and `.json`.

1. **Intercept at the DOM, in the isolated world.** Take the `File` out of the page's hands at the moment the
   user hands it over, hold it, and give back a sanitized `File` through the page's file input, by one route
   chosen in advance. Never touch the network layer.
2. **Parse by format, scan a projection, splice replacements back.** Everything outside the replaced values
   stays byte-identical. A file that cannot be rebuilt into the same structure is not uploaded.
3. **Fail closed.** Scan error, rebuild error, or re-injection error means nothing reaches the page. The user
   can always choose "Upload original"; the extension never chooses it for them.
4. **Reuse the identity vault and replacement modes unchanged.** A file and a prompt that mention the same
   person get the same token.
5. **Off by default, zero manifest changes.** `npm run check:permissions` and
   `npm run check:privacy-boundary` pass unmodified.
6. **Say "redacted" only when it is true.** From Phase 2 on, converting a document to sanitized text is a
   different product promise from rewriting the document, and the UI names which one happened.

## Phase 0 — spike (before any Phase 1 code)

Every re-injection design depends on facts this ADR could not verify. One short spike per supported site,
recorded as captured DOM fixtures next to `tests/fixtures/site-dom/*.html`:

| Question | Why it decides the design |
|---|---|
| Is the file `<input>` attached to the document, inside a shadow root, or created detached and clicked? | A `window` capture listener sees the first, part of the second, and none of the third. |
| Does the site accept `input.files = …` plus untrusted `input` / `change` on its file input, for a file that arrived by picker, by drop and by paste? Where it does not, does it accept an untrusted `drop` / `paste` carrying a `DataTransfer` built in the isolated world, with `files` and `items` intact as the page sees them? | Re-injection is exactly this. The answer per site and per entry point becomes that site's one route. |
| How many file inputs does the page have, what does each accept, and how many drop zones are there? | A file dropped on one zone must not be re-injected into another zone's input. |
| After a successful attach, does the file name appear in the page's text? | It is the only site-independent evidence that re-injection worked. |
| What does the clipboard carry when a file is copied in Finder, in Windows Explorer, and when cells are copied in Excel or Sheets? | The paste precedence rule below is written from general knowledge of these; none was checked here. |
| Does any path use `showOpenFilePicker()`? | No DOM event exists for it; only a main-world patch can see it. |
| Does the upload start on attach or on send? | Sets how early the hold must be established. It does not change the design: the hold is synchronous either way. |
| What does the drop-zone UI do when `drop` never arrives? | Decides whether a synthetic `dragleave` is needed on cancel. |

If a site turns out to use only paths the isolated world cannot hold, Phase 1 ships for the other sites and that
site shows the "not reviewed here" signal described below.

## Phase 1 — interception and re-injection

### Entry points

| Entry point | What the page does (unverified) | Hold | Re-inject |
|---|---|---|---|
| Attached `<input type="file">` | Hidden input, clicked by the attach button; framework listens for `change` through delegation at its root | Capture `input` and `change` on `window`; copy `input.files` into an array; **set `input.value = ''` synchronously**; `stopImmediatePropagation()` | `input.files = dataTransfer.files`, then dispatch `input` and `change` (bubbling) on the same element |
| Drag and drop | Listener on the composer or the whole page reads `event.dataTransfer.files` | Capture `drop` on `window` when `dataTransfer.types` includes `Files`; read the files synchronously; `preventDefault()` + `stopImmediatePropagation()` | The file-input route, on the input that serves the zone the file was dropped on |
| File paste | `paste` handler reads `clipboardData.files` | Same listener phase as `PasteInterceptor`; ownership by the precedence table below | The file-input route |
| Detached `<input>` or `showOpenFilePicker()` | Created in script, never in the DOM | **Cannot be held from the isolated world** | — |

### One re-injection route, and no automatic second attempt

The first draft of this ADR re-injected a dropped file with a synthetic `drop`, a pasted file with a synthetic
`paste`, and "fell back to the file-input route". That fallback had no usable trigger. `dispatchEvent` returns
whether a listener called `preventDefault()`, and a drop handler normally does that first, before it looks at the
files. So the return value reads "handled" when nothing was attached, and trying the second route when the first
did work attaches the file twice.

**Decision:**

- The file input is the re-injection route for every entry point: `input.files = dataTransfer.files`, then
  `input` and `change`. It is the route a picker selection takes natively, so it is the one a site is least
  likely to treat differently.
- The input is chosen before dispatch, in this order: the element the files were taken from, if still connected;
  the adapter's `getFileInput?()` hint; the only connected `input[type="file"]` whose `accept` admits the file.
  Several candidates and no hint is a failure, not a guess.
- A synthetic `drop` or `paste` is used only for a site and entry point where Phase 0 showed the input route does
  not work and the synthetic event does. That is recorded as the site's route; it is never a run-time fallback.
- **Exactly one route is attempted per action.** If it cannot be attempted, or cannot be confirmed, the sanitized
  copy is offered as a download and the user decides.
- **Confirmation is by evidence on the page, not by the dispatch.** After re-injection the page's text is read
  for the output file name for a few seconds, the same site-independent kind of observation ADR-0001 uses for
  tokens. Seeing it confirms the attach. Not seeing it proves nothing (a site may truncate or not show the
  name), so the result is a notice — "Couldn't confirm that *name* was attached" with **Save a copy** — and no
  retry.

Whether an isolated-world `DataTransfer` reaches the page with `files` and `items` intact is a Phase 0 question.
No evidence was found here that it does not, and the input route depends on it less than a synthetic `drop`
does: the page reads `input.files`, not the transfer object.

A site with more than one drop zone (a composer and a project-files pane, say) needs each zone mapped to its
input. Until Phase 0 has done that for a zone, a drop there follows the unsupported-file flow.

### Paste precedence

`PasteInterceptor` takes over any paste with at least `MIN_PASTE_LENGTH` characters of `text/plain` and inserts
the text alone (`paste-interceptor.ts:176-206`). "The file guard owns the paste when the text path declines it",
as first drafted, breaks on two ordinary clipboards (both unverified here; see Phase 0):

- A file copied in a file manager can carry the file **and** its name as `text/plain`. The text path would take
  the paste, drop the file and insert the file name.
- Cells copied from a spreadsheet carry the text **and** a bitmap of the selection as an `image/png` file. The
  user wants the text.

With `fileUploadGuardEnabled` on, one coordinator decides before either interceptor acts. "Names only" means
`text/plain` is empty or consists of the files' names or paths.

| `clipboardData.files` | `text/plain` | Owner |
|---|---|---|
| none | anything | Text path, as today |
| at least one non-image file | names only | File guard. The text is discarded; the name is reviewed as part of the file |
| at least one non-image file | other text | File guard holds the files; the text goes through the normal text review. Neither is dropped |
| images only | other text | Not the guard's. The text path behaves exactly as today, including for text under `MIN_PASTE_LENGTH` |
| images only | names only | File guard, unsupported-file rule for images |

The fourth row does not ask for `text/html` or `text/rtf` to be present. Today's behaviour does not depend on
them, and requiring them would send a plain-text-plus-image clipboard to the image prompt.

`PasteInterceptor` needs one early check of the coordinator's answer. With the guard off the answer is always
"text path", and its behaviour is unchanged.

Points that are easy to get wrong:

- **Clearing the input is the block; stopping propagation is not.** `change` does not cross a shadow boundary
  and `input` does, so for an input inside a shadow root the `window` listener sees `input` only, and the page's
  own `change` listener still runs. If the input was emptied during `input`, that listener finds no files.
  `File` objects stay readable after the input is cleared.
- **`event.target` is retargeted** for a shadow-hosted control; use `composedPath()[0]`, as the paste path
  already does (`paste-interceptor.ts:387-390`).
- **`DataTransfer` is readable only inside the handler.** Files are copied out synchronously, before the first
  `await`.
- **A dropped directory** (`webkitGetAsEntry().isDirectory`) is handled as an unsupported type.
- **A drag that carries text and no files is left alone.** (Dragged text is not reviewed today either; see
  "Observations".)

### No loops

Re-injection dispatches the same event types the interceptor listens for. `dispatchEvent` is synchronous, so a
module-level `reinjecting` flag set around the dispatch is sufficient and exact: the interceptor's own listeners
return at once while it is set. Where a site's route is a synthetic `paste`, `PasteInterceptor` sees it too and
consults the same flag.

`event.isTrusted` is not used as the discriminator. It would also wave through events the page synthesizes
itself.

### Before settings are known: pass through

`PasteInterceptor` holds a paste that arrives before settings load, then restores it if protection turns out to
be off (`paste-interceptor.ts:209-223`, `content-script.ts:965-967`). The file guard does the opposite and lets
uploads through until settings say it is on. The paste default protects every user; this feature is opt-in, and
routing every upload of every user through re-injection, the most fragile step, to cover the few milliseconds
after `document_start` is the worse trade. The listener is still registered synchronously at `document_start` so
that, once enabled, page scripts cannot win the capture race.

### Paths the guard cannot hold

A privacy tool that silently stops reviewing is the failure this codebase has been organized to avoid
(`content-script.ts:252-289`). The file guard gets the same treatment as a missing composer:

- The existing main-world script gains an **observe-only** patch, in the style of the clipboard patch
  (original called first, notification after, never blocking): `HTMLInputElement.prototype.click` /
  `showPicker` on a `type="file"` input that is not connected, and `window.showOpenFilePicker`. It posts a
  notification with no file content.
- The content script turns that into a chip reason alongside the existing ones
  (`src/shared/page-status-chip-reason.ts`): "File review is on, but this page opened a file picker Privacy
  Guardrail cannot review."

Whether to go further and hold such files in the main world is decided by Phase 0. It would put file handling in
the world the threat model calls "exposed to page behavior" (`threat-model.md:35-37`); the page already has the
file, so the exposure is to tampering with the sanitized copy, which harms only the page's own user.

Site adapters stay hints (ADR-0001). `SiteAdapter` gains an optional `getFileInput?()` used to pick between
candidate inputs when re-injecting a dropped or pasted file. A rotted hint costs the re-injection — the user is
offered the sanitized copy as a download — and never the hold.

### Considered and rejected for interception

| Option | Why not |
|---|---|
| Wrap `fetch` / `XMLHttpRequest` in the main world and rewrite the upload body | Vendor-specific multipart or chunked or pre-signed formats; rots silently; the privacy-boundary check forbids these primitives in `src/`, rightly. |
| `declarativeNetRequest` / `webRequest` | New permission; cannot run async local analysis on a request body. |
| Intercept the attach button's click and show our own picker | Selector-dependent gate, the pattern ADR-0001 removed; misses drop and paste. |
| Let the upload happen, then remove the attachment and re-attach | The original has left the machine by then. |

## Phase 1 — format-aware scanning and reconstruction

### One model for all four formats

A codec per format (proposed: `src/shared/file-formats/`) does two things:

- `parse(source)` → an ordered list of **segments**. A segment is a range of the source string plus its decoded
  value: a prose block, a CSV cell, a JSON string.
- `rebuild(source, replacements)` → the source with each changed segment re-encoded and spliced into its range.

Detection runs on a **projection**: the decoded segment values in document order, joined by separators.
A span is mapped back to the segment it falls in. Replacement is computed per segment with the vault calls
`anonymizeWithVault` makes (`src/shared/anonymizer.ts:117-130`), over string-index spans in one pass (see
"Offsets"), then encoded by the codec.

### Projection separators

The first draft said separators were something "no span may contain". Nothing guarantees that by itself; what
the code does guarantee is narrower and specific:

- NER builds a span by joining same-type tokens only across a gap of at most 3 characters from the set
  space, tab, `._@:/+-` (`ner-provider.ts:1092-1097`, `:1336`). **A tab or a space between two cells is
  therefore joinable**; a gap containing `|` or a newline is not.
- The regex recognizers accept one `\s`, `-` or `.` between digit groups (`regex_recognizers.rs:23-29`, `:38`,
  `:46`), and `\s` matches tab and newline. **Three numeric cells separated by tabs, or a one-column file of
  numbers separated by newlines, can match as one phone or card number.**

So whitespace alone must not separate segments. **Rule:** every separator contains a character that is outside
both sets. Starting choice, to be confirmed on the structured-data corpus:

| Structure | Projection |
|---|---|
| CSV record | Cells joined by space, vertical bar, space; a bar and a newline end the record |
| JSON member | Key, colon, space, value, then a bar and a newline; array elements joined as CSV cells are |

A unit test pins the rule to `JOINABLE_GAP_PATTERN` and to the recognizer patterns, so a change to either that
makes the bar separator joinable fails a test instead of fusing cells.

Mapping back, in this order:

1. A span that covers only separator characters is dropped.
2. A span inside one segment maps to it.
3. A span that still crosses a separator (the non-aligned decoding path, or a future pattern) is **split at the
   separators and each part kept**, marked "split across cells" in the review, selected by default. Dropping it
   was considered and rejected: the usual cause is a real entity laid out across cells, a first-name column
   beside a surname column, and the project's stated policy is that a false positive costs a dismiss and a false
   negative costs a leak (`ner-provider.ts:183-188`). The mark is what lets the user deselect the `2026` that
   came along with a name.

### Segment roles: a key is not a value

A JSON key and the header row of a CSV are schema as often as they are data. `"grant"`, `"chase"`, `"jordan"`
and `"organization"` are ordinary property names, and a model reading them without a sentence around them may
call them a person or an organization. Replacing one renames the property and breaks whatever consumes the
file, while the output is still valid JSON and passes the equivalence check.

Segments carry a role: `value`, `key` or `header`. `PiiSpan.source` (`message-types.ts:50`, `:59`) already says
which detector produced a span.

| Role | Detected by | Default in review |
|---|---|---|
| `value` | anything | Selected, as for a paste |
| `key`, `header` | a pattern recognizer (`source: 'regex'`): e-mail, phone, IBAN, card, SSN — the case of a map keyed by address, `{"jane@acme.example": …}` | Selected, badged "JSON key — changes the schema" / "column header" |
| `key`, `header` | NER only, and the text is identifier-shaped (`^[A-Za-z_$][A-Za-z0-9_$]*$`) | **Not selected**, same badge; the user opts in |
| `key`, `header` | NER only, not identifier-shaped (`"Jane Doe"` as a key) | Selected, same badge |

The CSV header role is given to the first record only when the sniffer judges it a header; otherwise every cell
is a `value`.

The cost is stated under residual risks: a map keyed by bare first names (`{"jordan": …, "maria": …}`) is
identifier-shaped, and its keys are not replaced unless the user selects them.

Review rows are grouped by (type, normalized value, **role**), so declining a key does not decline the same
string where it appears as a value.

### Offsets

Detection returns UTF-8 byte offsets, and every existing consumer converts them by walking the text from its
start: `byteOffsetToStringIndex` per span in the anonymizer and in code-region tagging, `stringIndexToByteOffset`
per allowlist match (`text-offsets.ts:7-31`, `anonymizer.ts:118-119`, `review-spans.ts:15`, `feedback.ts:73-78`).
For `.txt` and `.md` the segment is the whole text, so calling these on the file is O(n·k) both before review
and at replacement — on the order of 10⁹ steps for 1 MB and 2,000 spans (estimate). The first draft claimed
that replacement "runs per window" and so avoided this. It does not: replacement runs once, after review, over
segments.

**Decision:** byte offsets do not leave the window they arrived in.

1. When a window's `PII_RESULT` arrives, `prepareReviewSpans` (`review-spans.ts:21-37`) runs on that window's
   text with that window's spans. Its cost is bounded by the window size.
2. The surviving spans are converted to UTF-16 string indices in one forward pass over the window — a new
   `byteOffsetsToStringIndices(text, sortedOffsets)` beside the existing helpers, O(window + spans) — and
   shifted by the window's start index.
3. From there the file flow holds string indices only. Overlap duplicates are merged on indices.
4. Replacement is one left-to-right splice per segment over index spans, making the same three calls
   `anonymizeWithVault` makes per span — `upsertEntity`, `activeReplacement`, `entityMap.addExternal` — or
   `entityMap.add` when the vault is off. This is a new index-based entry point in `anonymizer.ts`; the two
   existing functions are not changed. Cost is O(n + k) in the text; vault lookup stays linear in the number of
   records (`identity-vault.ts:169-178`) and is done once per distinct identity, not per occurrence.

Two things `prepareReviewSpans` does need the whole document, and are handled outside the per-window call:

- **Code fences can span windows.** `findCodeRegions` runs once on the full text (it returns character ranges,
  `code-region-finder.ts:1-16`) and spans are tagged by string index, in place of `tagCodeBlockSpans`.
- **An allowlist or blocklist phrase can straddle a prose window edge.** The window overlap must be at least as
  long as the longest list pattern; structured windows end on segment boundaries, which a phrase cannot cross.

Two invariants, both enforced at run time and both unit-tested as properties:

1. **Identity.** With no approved spans, `rebuild(source, {}) === source`, byte for byte, including BOM and
   line endings.
2. **Structural equivalence.** After replacement the output is parsed again and must have the same shape: same
   record and column counts for CSV; same paths and same value types (except where the review announced a
   change) for JSON. If it does not, the file is not offered for upload.

### Per format

| Format | Segments | Encoding back | Hazards handled |
|---|---|---|---|
| `.txt` | The whole text | Identity | Encoding, line endings |
| `.md` | The whole text. Markdown is read by the model as text, so it is scanned as text | Identity, plus one backslash after a placeholder where the next character would turn it into a link (below) | `_` between alphanumerics does not open emphasis. Fenced code follows the existing `skipCodeBlocks` setting through `findCodeRegions`. PII in link targets is replaced like any other text; the link breaks, which is the intended result |
| `.csv` | One per cell. Delimiter sniffed from `,` `;` tab `\|` by column-count consistency; RFC 4180 quoting; quoted newlines | Quote the cell if it was quoted before, or now contains the delimiter, a quote, CR or LF. Double embedded quotes | A replacement never gains a leading `=`, `+`, `-`, `@` the original cell did not have (formula injection). Ragged rows preserved. Sniffing failure → plain-text fallback |
| `.json` | One per string token, keys included with the `key` role, found by a lexer over the source — not by `JSON.parse` → `JSON.stringify`, which would reformat the file, lose big-number precision and collapse duplicate keys. Number literals are segments too | Changed strings through `JSON.stringify(value)`; unchanged tokens keep their source bytes, escapes included | A span on a number literal (phone or ID stored as a number) replaces the whole literal with a string; valid JSON, but a type change, shown in review. Two keys that normalize to one vault record (`normalizeKey`, `identity-vault.ts:88`) would collide; the equivalence check catches it and the file is blocked with that explanation. Invalid JSON → plain-text fallback |

**A placeholder must not become a Markdown link.** `Met Jane Doe(PM) yesterday` becomes
`Met [PERSON_1](PM) yesterday`, which CommonMark reads as a link with text `PERSON_1` and target `PM`; the
`(PM)` vanishes when rendered. `[PERSON_1][x]` is a reference link, and a line that begins `[PERSON_1]: …` is
a link definition that renders as nothing. In `.md` only, when an inserted bracketed placeholder is immediately
followed by `(` or `[`, or sits at the start of a line and is followed by `:`, the codec inserts a backslash
before that following character: `[PERSON_1]\(PM)`. All three are valid CommonMark escapes and render as the
bare character.

- The token itself is left intact. Escaping the brackets (`\[PERSON_1\]`) would stop a verbatim echo from
  matching the exact-token scan (`transcript-scan.ts:24`).
- Not applied inside fenced or inline code, where a backslash is literal and no link can form.
- Not applied to synthetic replacements, which carry no brackets.
- The rule looks only at the character after the inserted token, so a name already inside link text
  (`[Jane Doe](…)` → `[[PERSON_1]](…)`) is untouched.
- A model that echoes the escaped form restores to `Jane Doe\(PM)`; the stray backslash is cosmetic.

**Plain-text fallback forces placeholder form.** When a `.csv` or `.json` cannot be parsed, it may be scanned as
text, with the review saying that structure is not guaranteed. In that mode replacements are always the typed
placeholder, whatever the record's mode: `[TYPE_N]` contains no delimiter, quote or backslash, while a synthetic
value can (addresses contain commas, and a user may edit a synthetic value to anything —
`identity-vault.ts:310-312`). Both forms reverse.

**Encoding.** UTF-8 with or without BOM, and UTF-16 with BOM, decoded with a fatal `TextDecoder`. The output is
written in the same encoding with the same BOM. Anything else — including Windows-1252 CSV exports, which are
common — is treated as an unsupported file in Phase 1 instead of guessed at. A file with NUL bytes is binary
whatever its extension.

**Type detection** is by extension plus the content check above. `File.type` is not trusted (a `.csv` reports a
spreadsheet MIME type on some systems).

**The file name is data.** `Jane_Doe_contract.txt` is uploaded along with its contents. The name stem is scanned
as its own segment and renamed in the output when a span is approved. The extension is kept.

**The output** is `new File([bytes], name, { type, lastModified })` with the original's type and timestamp.

### Chunking against pipeline limits

The limit that matters is not `MAX_TEXT_LENGTH`. It is that one `DETECT_PII` is one un-interruptible,
progress-less request that passes through a Manifest V3 service worker.

**Decision:** the content script splits the projection into **windows** and sends one `DETECT_PII` per window,
in sequence, each with its own `requestId`.

- Windows end on segment boundaries (a CSV record, a JSON value) or on line or paragraph boundaries for prose.
  Prose windows overlap by a few lines and duplicate spans in the overlap are merged, the same rule
  `mergeOverlappingNerSpans` applies inside the offscreen document. Token-level chunking inside each window is
  unchanged.
- Progress is real ("part 7 of 31"). Cancel takes effect between windows through the existing
  `CANCEL_DETECTION`.
- Each request is short, which keeps clear of the service worker's per-request lifetime limit and keeps each
  message far below the runtime-message size limit (both general Chrome behaviour, not verified here).
- Windows are small (proposal: at most 16 KB of projection), which is what bounds the per-window filtering and
  offset conversion described under "Offsets".
- Nothing is re-injected until every window has answered. This is the send gate from the acceptance criteria
  agreed for issue #38, and the windowing is the plumbing #38 needs; a paste could later use it too.

**Size limits (proposals, to be set from measurement):** 1 MB of decoded text per file, 10 files per action.
Estimate: 1 MB is roughly 250,000 tokens, about 600 NER chunks at the current stride. At 50 ms per chunk that is
half a minute; at 500 ms it is five minutes. The cap should come from measured per-chunk time on WebGPU and on
WASM, not from this arithmetic. A file over the cap follows the unsupported-file flow.

### A scan that failed is not a clean scan

The file flow needs to tell three outcomes apart, and today the first two look alike (see the table in Context):

| Outcome | File flow |
|---|---|
| Scanned, nothing found | Upload the original, say so |
| Scan failed | Hold. Offer retry, "Upload original", cancel |
| Scanned by regex only (Local AI off, failed, or auto-disabled) | Continue, and state in the review that names, places and addresses were not checked |

This needs one additive change: the offscreen `catch` (`offscreen.ts:89-100`) includes an `error` field as the
service worker's already does (`service-worker.ts:473-477`), and the result carries whether NER contributed.
Both are optional fields; the paste path keeps its current behaviour and is not changed by this ADR.

## Phase 1 — integration with existing subsystems

### Settings and Experimental status

| Setting (proposed) | Default | Notes |
|---|---|---|
| `fileUploadGuardEnabled: boolean` | `false` | In `DEFAULT_SETTINGS` (`constants.ts:246`), validated in `normalizeSettings` (`storage.ts:87`). Subordinate to the master `enabled` |
| `unsupportedFileBehavior: 'ask' \| 'upload-unreviewed' \| 'block'` | `'ask'` | Shaped like `cancelDetectionBehavior` (`message-types.ts:332`) |

Surfaced as an "Experimental" card in the popup settings tab (`src/popup/components/SettingsTab.svelte`, beside
"Behavior") and on the options page (`src/options/App.svelte`). Settings already reach the content script
through `chrome.storage.onChanged` (`content-script.ts:1085-1106`).

No manifest change: no permission, no host, no new content-script entry (the observer joins
`clipboard-interceptor-page.ts`), no web-accessible resource.

### Identity vault and replacement modes

Replacement has the same semantics as a paste (`content-script.ts:772-796`): the shared in-memory vault and
`settings.defaultReplacementMode` when the vault is on, the conversation `EntityMap` when it is off. It reaches
them through the index-based entry point described under "Offsets". One `saveIdentityVault` per file, after
review.

File-local numbering was considered and rejected: ADR-0001 rests on a token naming one identity per profile,
forever.

Two costs follow, neither verified by measurement:

- **Vault growth.** A contact export can create thousands of records in one action. The vault is one
  `chrome.storage.local` value rewritten whole on every save (`identity-vault.ts:154-157`), the manifest does not
  request `unlimitedStorage`, and the content script does linear scans over the records on page activity
  (`content-script.ts:509-514`, `:980-988`). Phase 1 shows the number of new identities in the review and asks
  for a second confirmation above a threshold (proposal: 200).
- **Synthetic mode in data files.** A synthetic e-mail address in a CSV column is indistinguishable from a real
  one to anyone who later reads the model's output. That is already true for prose; it is more consequential for
  data. The review names the mode in use.

### Conversation scope (ADR-0001)

After re-injection the tokens emitted into the file are added to the tab ledger and recorded exactly as after a
paste (`content-script.ts:804-813`, `:644-660`). What differs is what happens next:

- The filer moves a token to the conversation's real URL when it **sees the token rendered in the transcript**
  (`conversation-filing.ts:91-92`). A token that exists only inside an attachment is never rendered. It is
  moved only if the model echoes it verbatim.
- With the vault on, an unaltered token resolves with no scope at all (ADR-0001, decision 2), so replies that
  quote `[PERSON_7]` exactly are restored as usual. What is lost is the tolerant case: after a reload, a
  **mangled** form of a token that was never echoed verbatim does not resolve, because its record stayed under
  the URL the upload was composed at.
- With the vault off, the pairs are in session storage under that same URL
  (`storage.ts:340-358`), so after a reload nothing from the file resolves until a token is echoed.

This is the degradation ADR-0001 chose — precision, not protection — and Phase 1 accepts it. A fix that stays
within ADR-0001 exists: treat the tokens emitted into one file as a batch and move the batch when any member is
observed. It is evidence-based and adds no route knowledge. It is listed as an open question, not built
speculatively.

### Review UI

Reused as is: the closed-shadow host pattern and `OverlayCallbacks` contract (`overlay.ts:45-99`,
`overlay-model.ts:18-25`), the entity row components and dismiss menu (`src/ui/overlay/components/`), allowlist
and blocklist handling and thresholds through `prepareReviewSpans` (`review-spans.ts:21-37`, per window), the preview
resolver (`content-script.ts:718-744`), `ScanningIndicator` with its Cancel and Esc
(`scanning-indicator.ts:106-110`, `:166-168`), and `CancelDecisionDialog`'s ask-and-remember shape for the
unsupported-file prompt.

Extended, because the paste overlay assumes a paste-sized text:

- **Grouped by identity, not by occurrence.** One row per (type, normalized value, role) with a count and a few
  context snippets; one decision applies to every occurrence in that role. Type and normalized value are how
  the vault keys records (`identity-vault.ts:169-178`).
- **Badges** for what a paste never has: "JSON key — changes the schema", "column header", "split across
  cells", "number → text".
- **No full-text render.** Snippets and a bounded preview replace `buildHighlightedHtml` over the whole input.
- **Manual additions replace every occurrence**, not the first (`overlay-model.ts:237-239`).
- **A header that states the facts of the scan:** file name (and the new name), format, how it was parsed
  (structured or plain-text fallback), whether Local AI took part, new identities to be created, any type
  changes.
- **Determinate progress** in the indicator.
- Several files in one action are reviewed in sequence and re-injected together, since one `change` event
  carries one `FileList`. Declining one file removes it from the set.

Actions: **Replace and upload**, **Upload original** (explicit, as `onPasteOriginal` is today), **Cancel**
(uploads nothing, always — it does not inherit a remembered `cancelDetectionBehavior: 'paste-original'`).

### Failure handling

| Event | Result |
|---|---|
| Scan error, offscreen closed, window times out | File held; retry / upload original / cancel |
| Equivalence check fails | File held; explanation; upload original / cancel |
| Re-injection cannot be attempted (no input resolves, several candidates and no hint, or the target left the DOM during review) | Nothing uploaded; the sanitized copy is offered as a download (`<a download>` on a blob URL; no `downloads` permission) so the review is not lost |
| Re-injection attempted, file name not seen on the page afterwards | "Couldn't confirm that *name* was attached" with **Save a copy**. No second route is tried: a second attempt after a first that did work would attach the file twice |
| Extension reloaded mid-review (`isExtensionReloadError`, `paste-interceptor.ts:22-29`) | Nothing uploaded; "Refresh this page", as for a paste (`:283-287`). Uploads stay held until the refresh |
| User presses Send during review | The message goes without the attachment; the file was never on the page |
| Cancel on drop | Best-effort synthetic `dragleave` so the site's drop zone closes (Phase 0) |

There is no timeout that uploads. Slowness escalates the indicator's wording as it does today
(`scanning-indicator.ts:177-201`) and waits for the user.

### Unsupported files in Phase 1

A `.pdf`, `.docx`, image, oversized file or undecodable text file, with the guard on:

| `unsupportedFileBehavior` | Behaviour |
|---|---|
| `'ask'` (default) | Held. Dialog: "Privacy Guardrail can't review *report.pdf* yet." — **Upload without review** / **Cancel**, with "remember my choice" |
| `'upload-unreviewed'` | Passed through with a visible notice each time |
| `'block'` | Not uploaded; notice |

Passing these through silently was rejected: a user who turned on file review and attaches a PDF would
reasonably believe it was reviewed, which is the "unsupported behavior mistaken for protection" threat
(`threat-model.md:47`) in a new place. Passing through still uses re-injection of the untouched original, so it
shares that step's risk; the notice says the file was not reviewed, never that it is clean.

## Roadmap

Each phase leaves Experimental only on its own evidence. Later phases are plans, not commitments; the hazards
are listed because they decide the scope.

| Phase | Scope | New dependency | Promise made to the user |
|---|---|---|---|
| 0 | Spike on the three sites; DOM fixtures | — | — |
| 1 | `.txt` `.md` `.csv` `.json`: hold, scan, review, rebuild, re-inject | none | "Personal data in this text file was replaced" |
| 2a | `.docx` / `.xlsx` → sanitized **text export** (`.md`, one `.csv` per sheet) | zip reader | "Converted to text and replaced; formatting not kept" |
| 2b | `.docx` / `.xlsx` rewritten in place | zip writer | "Replaced in the document" — only for parts on the allowlist |
| 3a | PDF with a text layer → sanitized **text export** | PDF text extractor | "Text extracted and replaced; this is not a redacted PDF" |
| 3b | True PDF redaction | redaction engine, licence permitting | "Redacted" |
| 4 | OCR for images and scans; batching; standalone sanitizer; artifact de-anonymization | OCR runtime and language data | per item below |

### Phase 2 — Office documents

An OOXML file is a zip of XML parts. The visible text is one of many places personal data sits.

**Where binary parsing runs.** The content script cannot start a worker from an extension URL, and runtime
messages are JSON. Getting file bytes to an extension page is an open design point for Phase 2: chunked transfer
over a port, or an extension-origin frame that receives a transferred `ArrayBuffer`
(`offscreen/offscreen.html` is already web-accessible on the supported hosts, `manifest.json:58-73`). Phase 1
avoids the question: text codecs are small and run in the content script; only projection text crosses to the
offscreen document.

**`.docx` hazards**

- Text is split across runs. One name can span three `<w:r>` elements with different formatting; replacement
  needs a rule for which run keeps the text.
- Personal data outside the body: headers, footers, footnotes, endnotes, comments (with author and initials),
  text boxes and other DrawingML text, field instructions, hyperlink targets in relationship parts, alt text.
- **Tracked changes keep deleted text** (`w:delText`) and author names on every revision.
- `mc:AlternateContent` stores the same text twice; both copies must change.
- Metadata: `docProps/core.xml` (creator, last modified by), `docProps/app.xml` (company, manager), custom
  properties, custom XML parts.
- Embedded objects and images (photographs, EXIF, embedded spreadsheets behind charts).
- Macros (`.docm`), digital signatures (invalidated by any edit), and password-protected files (not a zip at
  all) are refused.

**`.xlsx` hazards**

- Strings live once in `sharedStrings.xml`; rich-text strings are split into runs as in Word.
- Phone numbers and IDs stored as numbers, dates stored as serial numbers: detection needs the formatted value,
  and replacement changes the cell type.
- **Cached formula results** hold values computed from cells that have since been replaced; they must be dropped
  and recalculation forced.
- **Pivot caches copy the source data.**
- Hidden and very-hidden sheets, hidden rows and columns, comments and their authors, defined names, sheet and
  table names, data-validation lists, headers and footers, external links, connection strings.

**Decision for Phase 2:** an allowlist of parts the extension understands. A package with any other part that
can carry text is not rewritten in place. That is why 2a comes first: exporting the extracted text cannot leave
anything behind in a part nobody looked at. 2b is offered when the package contains only allowlisted parts, and
strips metadata by default.

Parsing limits apply to both: caps on entry count, uncompressed size and compression ratio (zip bombs); XML
parsed without DTD or external-entity processing.

A zip library is a new bundled dependency and goes through the licence and provenance review the threat model
already requires for bundled assets (`threat-model.md:50`).

### Phase 3 — PDF

Three different things get called "PDF redaction".

| Approach | What it does | Verdict |
|---|---|---|
| **Overlay**: draw a filled rectangle or annotation over the text | The text operators stay in the content stream. A chat provider extracts text from the file; it does not look at the page image. The overlay protects nothing | Never offered |
| **Stream editing**: replace text in the content stream | Text is positioned glyphs in font-specific encodings. Subset fonts lack glyphs for the replacement; one word is often split across operators and kerning arrays; incremental saves keep older revisions of every object in the file | Not attempted in-house |
| **True redaction**: remove the content, rewrite the file without earlier revisions, and sanitize metadata, annotations, form fields, attachments, hidden layers, scripts, and structure-tree `ActualText` / alt text | What dedicated tools do | Phase 3b, only with a vetted engine |
| **Conversion**: extract the text, replace, upload as text | Lossy by design: layout, images and often table structure are lost. Nothing of the original file is uploaded, so nothing can be left behind in it | **Phase 3a** |

Phase 3a details:

- Extraction must cover annotation contents and form-field values, not only page text, or say that it did not.
- A PDF with no text layer (a scan) yields nothing; it is reported as unsupported until Phase 4, never as clean.
- Encrypted PDFs are refused. Signed PDFs are converted like any other; the signature does not survive, and the
  review says so.
- The extractor runs on an extension page with script evaluation disabled; `extension_pages` CSP already forbids
  `eval` and allows WASM (`manifest.json:81-83`).
- The UI and the output file name say "converted to text". The word "redacted" does not appear.

Phase 3b is conditional on an engine whose licence fits this project's distribution (several capable engines are
copyleft or commercial) and whose output passes a leak test: every original value absent from the output bytes,
from extracted text, and from metadata. A rasterize-and-rebuild variant (render pages to pixels, paint over the
boxes, emit an image-only PDF) removes the text layer by construction, at the cost of large files, lost
selectable text, and exposure wherever a glyph box is slightly wrong.

### Phase 4 and beyond

**Images and scanned documents (local OCR).**
- Language data has to be packaged. Remote fetch is excluded by the privacy boundary and by the same rule that
  keeps `allowRemoteModels = false` (`check-privacy-boundary.js:116-145`). The NER model covers 24 EU languages;
  OCR data for that many languages is a package-size decision.
- Options to evaluate: a WASM OCR engine, or an ONNX OCR model on the ONNX Runtime Web build that already ships
  (`ner-provider.ts:162-174`).
- Memory: the NER model alone keeps the offscreen document near 1 GB (`constants.ts:263`). OCR is gated by the
  existing system-compatibility tiers (`src/shared/system-compatibility-policy.ts`).
- Image redaction is a pixel fill over word boxes, re-encoded through a canvas (which also drops EXIF). It does
  not cover faces, handwriting OCR misreads, or a photographed ID's non-text features. The promise is "text we
  could read was covered".

**Large-document performance.** Chunks run one inference at a time today (`ner-provider.ts:1500-1546`). Batching
several chunks per call on WebGPU, length-sorted to limit padding, is the obvious lever and is unmeasured. A
port-based streaming protocol would replace per-window requests if windows prove too coarse. Gate on memory tier.

**Standalone sanitizer surface.** An extension page where a file is dropped, reviewed and saved back to disk.
No re-injection, no site dependence, no permission (opened as the options page is, `service-worker.ts:533-537`;
saved with a download link). It serves unsupported sites and every unsupported upload path, and it is the safest
surface in this roadmap. It is placed in Phase 4 only because the confirmed scope puts in-page interception
first; the Phase 1 download fallback is its seed. See open question 6.

Hosting it needs **no change to `manifest.json`** either way. As a view of the existing options page
(`options/options.html#sanitize`; `options_page` is already declared, `manifest.json:48`) it adds nothing to
the build. As its own page it adds a webpack entry and an `HtmlWebpackPlugin` block (`webpack.config.js:41-49`,
`:154-180`) and no manifest key: an extension page opened by the extension is not a web-accessible resource.
`scripts/check-extension-permissions.js:27-57` inspects permissions, host permissions and the `matches` of
content scripts and web-accessible resources, none of which either option touches. The options-page view is the
smaller change; a separate page keeps the codecs and review UI out of the options bundle. Decide at
implementation.

**Response and artifact de-anonymization.** Restoration works today on rendered text and on copy
(`content-script.ts:597-607`, `src/content/clipboard-interceptor.ts`). Not covered:
- Files the model generates for download. Intercepting downloads needs a permission the audit forbids. The
  zero-permission route is the standalone page, run in reverse: drop the downloaded file, get originals back.
- Artifact and canvas panes rendered in cross-origin frames. Content scripts do not run there; reaching them
  needs new host permissions and is out of scope while the permission set is frozen.

## Threat model

To be merged into `docs/security/threat-model.md` when Phase 1 ships; not edited by this ADR.

**New assets:** contents and names of files the user attaches; the sanitized copies; a larger identity vault.

**Boundaries**
- Original file bytes are read in the content script and never leave it in Phase 1. Projection text goes to the
  offscreen document over the existing `DETECT_PII` path. Nothing is written to extension storage except vault
  records and conversation tokens, as for a paste. File contents are not logged, including under `debug`
  (which defaults to `true`, `constants.ts:252`).
- The page receives either the sanitized file, the original by explicit user choice, or nothing.
- The main-world observer carries no file content.

**In scope**
- An upload path the guard does not see, with the user believing it was reviewed.
- A scan failure presented as a clean result.
- A sanitized file that is structurally broken or whose replacement text changes its meaning (formula injection,
  duplicate keys).
- An unsupported file passing as reviewed.
- Personal data in the file name.
- Hostile or pathological input files (deep JSON nesting, enormous cells): the lexers are iterative and
  size-bounded.

**Non-goals**
- Everything in the existing non-goals (`threat-model.md:53-62`): no guarantee of complete detection, no
  compliance claim, no defence against a compromised browser.
- Defending against a supported site that deliberately evades the hold. The page controls its own DOM and could
  read a file through a path built to avoid these listeners. The guard protects against accidental disclosure by
  a cooperative page.
- Files reached by a site through a cloud-drive connector or URL import. They never pass through the browser as
  a `File`.
- Folders, archives, audio, video.
- Content the user types or pastes after the file is attached (covered by paste review, or not at all for typing).

**Residual risks**
- **Detection quality on tabular and structured data is unmeasured.** The NER model was trained and gated on
  prose and dialogue (ADR-0002, Context). A column of bare surnames has no sentence around it. Recall on CSV and
  JSON may be materially lower than on a paste, and the review cannot show what was not found.
- Sites can change their upload wiring without notice, as they change their composer.
- Re-injection relies on the page accepting synthetic events, and success can be confirmed only where the site
  shows the file name. Elsewhere the user is told it could not be confirmed.
- JSON keys and CSV headers that are identifier-shaped and found only by NER are left alone unless the user
  selects them. A map keyed by bare first names keeps its keys.
- The paste precedence rule rests on what operating systems put on the clipboard, which was not checked here.
- A type change (number → string) or renamed file may matter to what the user asked the model to do.
- Vault growth and its storage ceiling.

## Verification plan

**Unit (Jest, `npm test`)**
- Codecs: the identity property over a corpus of awkward files (BOM, CRLF, quoted newlines, `;`-delimited,
  escaped JSON, duplicate keys, big numbers); the equivalence check accepting valid rewrites and rejecting
  constructed collisions; CSV quoting and the formula-injection rule; forced placeholders in fallback; encoding
  refusal.
- Windowing: spans on window edges found once; `byteOffsetsToStringIndices` against the existing per-offset
  helper on multi-byte text; projection ↔ segment mapping; a 1 MB, 2,000-span text filtered and replaced within
  a time budget, so an O(n·k) path cannot return unnoticed.
- Separators: the bar separator is not joinable under `JOINABLE_GAP_PATTERN`; tab-separated and
  newline-separated numeric cells are not reported as one phone or card number; a split span yields marked
  parts; a separator-only span is dropped.
- Roles: an NER-only hit on an identifier-shaped key or header is unselected by default; a pattern hit on a key
  is selected; key and value occurrences of one string are separate review rows.
- Markdown: the three escape cases, and the cases where no escape is added (code, synthetic value, name inside
  existing link text).
- Paste coordinator: each row of the precedence table; with the guard off, `PasteInterceptor`'s existing tests
  pass unchanged.
- Re-injection: one route per action; no second attempt when confirmation is absent; ambiguous inputs fail.
- Interceptor, in the style of `tests/content/paste-interceptor.test.ts`: input cleared synchronously; no
  re-entry under the flag; pass-through before settings and when disabled; each row of the failure table. jsdom
  has no usable `DataTransfer`, so these run against a small fake and prove logic, not browser behaviour.
- Settings normalization for the two new fields; the additive `error` field on `PII_RESULT`.

**Playwright against the built extension (`npm run test:e2e:harness`)**
Content scripts match only the four hosts, so fixture pages are served under a supported origin by request
interception (to be confirmed against `e2e/live/harness.ts`). One fixture per wiring pattern: delegated listener
on an attached input; input inside an open shadow root; detached input; drop zone; file paste. Each fixture
records every `File` its own listeners ever see. The assertion that matters:

> the page sees exactly one file, exactly once, its bytes equal the expected sanitized bytes, and a sentinel
> string planted in the original never appears in anything the page read.

"Exactly once" is the double-attach check. A fixture whose drop handler calls `preventDefault()` and then
ignores the files covers the other half: the guard must report "couldn't confirm", not success.

For the detached-input fixture the assertion is the opposite: the warning chip appears. Playwright cannot perform
a trusted OS file drag, so real drag and drop stays on the manual list.

**Site fixtures and live runs.** Phase 0 captures extend `tests/fixtures/site-dom/` and
`tests/content/site-dom-fixtures.test.ts` with each site's upload control. `npm run test:e2e:live` gains one
synthetic upload per provider. `docs/release/smoke-test-checklist.md` gains manual steps: picker, drag, file
paste, unsupported type, cancel, on each site.

**Detection quality.** Before the feature leaves Experimental: a synthetic CSV / JSON / log corpus scored through
the extension's own decoding, reported per type against the same model's prose numbers. This is a proposal to
add genres to the behavioural suite of ADR-0002, under that ADR's rules; it is not a training change.

**Gates:** `npm run check:permissions`, `npm run check:privacy-boundary` and `npm run validate:ci` unchanged and
passing; `manifest.json` diff empty.

## Exit from Experimental (Phase 1)

- Phase 0 answered for all three sites, fixtures committed.
- Harness assertion above green for every pattern a supported site uses.
- Measured scan time for the size cap on WebGPU and on WASM, and the cap set from it.
- Detection numbers on structured data published in the user docs' limitations page.
- Threat model, privacy policy and store listing updated; the listing currently describes text review only.

## Consequences

- **Easier:** the most common way to hand a document to a chat assistant gets the same review as a paste; the
  windowed scan gives issue #38 its plumbing; the download fallback is a first step to a site-independent tool.
- **Harder:** a second interception surface to keep alive against three vendors; a second review UI mode; format
  codecs that must be exact; from Phase 2, bundled parsers with their own licence and security upkeep.
- **Changed promise:** the extension starts holding and replacing files, not only text. A wrong rebuild is a
  worse failure than a wrong paste, because the user does not read the file again before it goes.
- **Unchanged:** permissions, hosts, the privacy boundary, vault semantics, ADR-0001, and the paste path while
  the guard is off. With it on, `PasteInterceptor` defers to the paste coordinator for clipboards that carry
  files.

## Observations outside this ADR's scope

Found while reading the code for this ADR. Not changed here; each deserves its own issue.

1. A detection failure on the **paste** path is shown as "✓ No personal data found" and the original is pasted
   (`offscreen.ts:96-100` → `paste-interceptor.ts:270-271`).
2. A paste that carries both text and files is taken over for its text, and the files are dropped by the
   `preventDefault()` (`paste-interceptor.ts:176-206`). If a file manager puts the file's name on the clipboard
   as text (unverified), pasting a copied file today inserts its name and discards the file. The paste
   coordinator fixes this only with the guard on.
3. Text dragged into the composer is not reviewed; only `paste` is listened for.

## Open questions to confirm before coding Phase 1

| # | Question | Recommendation |
|---|---|---|
| 1 | If Phase 0 shows a site uses only detached inputs or `showOpenFilePicker`: warn only, or hold in the main world? | Warn only in Phase 1; decide on main-world holding with the spike results in hand |
| 2 | Unsupported files: is `'ask'` the right default, and do images get their own remembered choice? Pasted screenshots are frequent | `'ask'`, remembered separately for images and for documents |
| 3 | Size cap and file-count cap | 1 MB and 10 files as placeholders until measured |
| 4 | New-identity confirmation threshold; any hard ceiling on vault size | Confirm above 200 new records; no hard ceiling in Phase 1, show vault size in the options page |
| 5 | Batch filing of a file's tokens (move all when one is observed), to keep tolerant restoration after reload | Defer; build only if the degradation is reported in use |
| 6 | Bring the standalone sanitizer page forward, ahead of Office and PDF? | Yes, as a small Phase 1.5: it reuses Phase 1's codecs and review, covers every path the in-page guard cannot, and needs no manifest change |
| 7 | JSON number literals detected as PII: replace with a string (type change) or leave and warn? | Replace, and show the type change in review |
| 8 | Non-UTF-8 text files (Windows-1252 CSV): refuse, or offer a guessed decoding? | Refuse in Phase 1 |
| 9 | Is "Upload original" always available, or can it be disabled by setting (`'block'` for everything)? | Always available in Phase 1; a strict mode is a later, separate setting |
| 10 | Does the file guard keep the output's original `lastModified`, and the original name when no span is in it? | Yes to both |
| 11 | NER-only hits on identifier-shaped JSON keys and CSV headers: unselected by default? | Yes. Breaking a schema silently is worse than asking the user to tick a key |

## Changes after adversarial review (2026-12-01)

Five findings were raised against the first draft. Each was checked against the code before anything changed.

| # | Finding | Outcome |
|---|---|---|
| 1 | "Replacement runs per window" does not bound the O(n·k) offset cost | **Accepted.** The claim was wrong for `.txt` / `.md`. Offsets are now converted per window on arrival and the file flow works in string indices; see "Offsets". Added: code fences and list phrases that span windows, which the proposed fix alone would have broken |
| 2 | Paste precedence breaks on file-manager and spreadsheet clipboards | **Accepted, with one change.** The image-plus-text row does not require `text/html` / `text/rtf`. The clipboard contents themselves are unverified and moved into Phase 0 |
| 3 | Synthetic `drop` / `paste` with a fallback risks a silent drop or a double upload | **Accepted in substance.** File input is the single route; no run-time fallback; confirmation by evidence on the page. **Not accepted as stated:** that an isolated-world `DataTransfer` arrives empty in the main world was asserted without evidence; it stays a Phase 0 question. Added: several inputs or drop zones are a failure, not a guess |
| 4a | No separator can stop a span crossing cells; clipping leaves half an entity in each | **Partly rejected.** In this codebase the aligned NER path cannot join across a gap containing a bar or newline (`ner-provider.ts:1092-1097`). The real defect was different and worse: tab and space **are** joinable, and the regex recognizers fuse digit groups across a tab or newline. The suggested multi-newline separator is whitespace and is not adopted. Splitting a crossing span is kept, not replaced by discarding, because a name across two columns is the common real case |
| 4b | NER hits on JSON keys rewrite schemas | **Accepted**, extended to CSV headers and to review grouping |
| 5a | `[TYPE_N](` becomes a Markdown link | **Accepted.** The following character is escaped, not the token; reference links and link definitions are covered too |
| 5b | State that an options-page sanitizer needs no manifest change | **Accepted, completed.** A separate extension page needs none either |

## Action items

1. [x] Approve or amend this ADR; answer the open questions. (Accepted 2026-12-01 with the
   recommendations in the open-questions table.)
2. [ ] Phase 0 spike on the three sites; commit fixtures; record findings in this file.
   **Not done.** No live page has been inspected. The upload inputs in `tests/fixtures/site-dom/`
   are synthetic and marked as such; the adapters' `getFileInput()` hint uses no site selector.
3. [x] Codecs and windowing with their property tests (no DOM, no site dependence).
4. [x] Additive `error` / NER-participation fields on the detection result. (The service worker's
   own failure answer now carries `error` inside `payload` as well as at the top level.)
5. [x] Interceptor, re-injection, main-world observer, chip reason.
6. [x] File review UI mode; unsupported-file dialog; settings and Experimental cards.
7. Harness and checklists:
   - [x] Harness fixtures and the sentinel assertion (`e2e/live/document-upload-harness.spec.ts`,
     fixture pages served under a supported origin).
   - [x] Smoke-checklist entries (`docs/release/smoke-test-checklist.md`).
   - [ ] Live upload step in `npm run test:e2e:live`, one synthetic upload per provider.
8. [ ] Measure; set caps; structured-data detection numbers. **Not done.** 1 MB and 10 files are
   still the placeholders from open question 3; no scan time was measured on WebGPU or WASM and
   no structured-data corpus has been scored.
9. Documentation:
   - [x] Threat model, privacy policy, user docs, README and changelog describe the feature as
     experimental, with its limits.
   - [ ] Chrome Web Store listing (`docs/release/chrome-web-store-listing.md`), which still
     describes text review only. To be updated before leaving Experimental, not before.

### Implementation status (2026-12-02)

Phase 1 and the Phase 1.5 sanitizer (open question 6) are implemented behind
`fileUploadGuardEnabled`, default off. What was built differs from the text above in these
places:

- **Settings.** There are three, not two: `unsupportedImageBehavior` holds the separate remembered
  choice for images that open question 2 recommended.
- **Windows are measured in UTF-16 code units**, 16,384 per window, not bytes. Prose windows
  overlap by `max(256, 2 × longest list pattern + 64)` — twice the list-pattern length rather than
  once — so that each of two overlapping windows can say which spans near the cut it owns.
- **Filtering runs on string indices in the file flow's own code**, not by calling
  `prepareReviewSpans` per window. `applyBlocklist` adds spans by string index to a list otherwise
  in byte offsets, which a per-window byte-to-index conversion would have turned into wrong
  positions on non-ASCII text.
- **The dry run replaces the "equivalence check fails" dialog in the common case.** The review
  rebuilds the file for the current selection each time it changes, so a selection that cannot be
  applied (colliding keys) disables the confirm button and says why before the user commits.
- **Vault changes are made on a copy** and adopted only after the rebuilt file passed its checks;
  one save per action, before re-injection.
- **The sanitizer is a view of the options page** (`options/options.html#sanitize`), with a
  restore mode for files a model wrote. That reverse direction is the first piece of "Response and
  artifact de-anonymization" from Phase 4.

**Phase 0, first findings (December 2026, checked by hand in Chrome on the live sites).**

| Site | File inputs | Scripted `drop` | Scripted `paste` | Route back for a drop or paste |
|---|---|---|---|---|
| Gemini | none until the "+" menu is opened, then three: two alike (documents, incl. `.csv`) and one for images and video | ignored | **attaches the file** | `paste` into the message box (`fileHandBack: 'paste'`) |
| ChatGPT, signed in | the input route attached a dropped `.csv` | not checked | not checked | file input |
| ChatGPT, signed out | the input route failed (no single input for a `.csv`; the drop zone lists image types only) | not checked | not checked | file input; the copy is offered |
| Claude | not checked | not checked | not checked | file input |

Two more observations from the same session:

- ChatGPT ignores a scripted `dragenter`, but counts scripted `dragleave` events against the real
  `dragenter` events it saw, and closes its "Add anything" drop zone only when the count is back to
  zero. Elements removed mid-drag never send their `dragleave`, so a single leave is not enough. The
  guard counts the real enters and leaves itself and, when it holds a drop, sends the page exactly
  the leaves it is still owed (`endPageDrag`).
- Gemini shows an attached file's name without its extension ("report" for `report.csv`).
  Confirmation also accepts the name without its extension.

Still open from "Exit from Experimental": every item. Phase 0 is answered only in part (above),
the harness is green only for fixture pages, no scan time has been measured, no structured-data
detection numbers exist, and the store listing is unchanged.

The harness's fixture pages do exercise two mechanics this ADR listed as Phase 0 questions — a
`DataTransfer` built in the isolated world assigned to `input.files`, and a main-world synthetic
`drop` read by the isolated-world listener — and its assertions depend on both working in the
Chromium the harness runs. That is evidence about Chromium, not about how any supported site
reacts to them.
