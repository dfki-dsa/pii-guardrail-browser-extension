# Changelog

All notable public changes to Privacy Guardrail will be documented in this file.

The project follows public beta release notes for `0.x` versions.

## [Unreleased]

- Three more chat sites are supported: Microsoft Copilot (`copilot.cloud.microsoft`, which is where both work and personal Microsoft accounts now chat; `copilot.microsoft.com` and `copilot.com` redirect there), Perplexity (`www.perplexity.ai`) and Mistral Le Chat (`chat.mistral.ai`). Pasted text is reviewed there as on the other sites, and replies get the reveal banner. If you already use Privacy Guardrail, the new sites are added to your list on update. Chrome will ask you to allow access to these three sites, because the extension needs it to run there and nowhere else.
- Experimental, and off by default: Privacy Guardrail can now review a document before it is attached. Until now it reviewed text you paste and nothing else, so pasting a paragraph was checked while attaching the file that paragraph came from was not. With **Document upload review** switched on, a `.txt`, `.md`, `.csv` or `.json` file that you attach, drag in or paste on a supported chat site is held, scanned on your device and shown for review before the page gets it. The review lists each person, address or number once with how often it occurs, instead of every occurrence. What you approve is replaced and the rest of the file is left exactly as it was — same layout, same line endings, same encoding — so a table is still a table and JSON is still valid JSON. If the file cannot be rebuilt into the same structure, it is not uploaded.
- A file's name is reviewed along with its contents, because `Jane_Doe_contract.txt` is uploaded too. Names of JSON keys and CSV column headings that only Local AI flagged and that look like field names (`grant`, `jordan`) are shown but left unticked, since replacing them changes the file's schema. A replacement in a CSV cell can never turn that cell into a spreadsheet formula, and a placeholder in a Markdown file can never be read as a link that swallows the text after it.
- Files the extension cannot review are no longer something it would let through without a word. With document upload review on, a PDF, a Word or Excel file, an image, a file over 1 MB, or a text file that is not UTF-8 or UTF-16 is held, and you are asked whether to upload it without review or not at all. The choice can be remembered, separately for images and for documents. Whatever you choose, such a file is described as not reviewed, never as clean.
- Some pages open a file picker that the extension has no way to see. When that happens while document upload review is on, a warning now appears on the page saying that a file chosen there is uploaded as it is.
- Experimental: a **Document sanitizer** on the options page. Drop a `.txt`, `.md`, `.csv` or `.json` file there to review it and save a sanitized copy to disk, then attach that copy wherever you like — on any site, including pages where the in-page review cannot see the file picker. The same card can do the reverse for a file an AI wrote for you: it puts your original values back wherever a placeholder or synthetic value from your identity vault appears, and saves the result as a new file.
- A scan that failed is no longer reported in a way that could be taken for a scan that found nothing. This matters for files: the document review holds a file whose scan failed and offers to retry, rather than treating it as clean. Review of pasted text is unchanged by this.
- Document upload review needs no new browser permissions and no new sites. File contents are read in memory on your device, are not written to the extension's storage, and are not sent anywhere by the extension.
- Known limits of the experimental document review: how well detection works on tables and structured data has not been measured and may be noticeably worse than on ordinary prose; a number stored in JSON that is replaced becomes text; and how each chat site wires its upload button has not yet been checked on the live sites, so on some pages the reviewed file may have to be saved and attached by hand.

## [0.5.2] - Public Beta

- The review pop-up now lists a value once when it appears several times in the same paste, marked with how many times it occurs. Previously each occurrence had its own row and you had to make the same decision for each one. Ticking, retyping or dismissing that row now applies to every occurrence, and the counts at the top of the review count rows, not occurrences. Only exact matches of the same type are grouped; spellings that differ in case or by a typo still get their own rows.
- A repeated value is now selected by default if any of its occurrences is detected with enough confidence. This also applies to auto-mode, so the same text is no longer replaced in one place and left unchanged in another.
- Each row in the review now shows the value on its own line across the full width, with its type, how often it occurs and the confidence underneath. Long values are no longer squeezed into a narrow column, and they can no longer hide the occurrence count.
- Version 0.5.1 was not published on the Chrome Web Store. Its review flagged an unused fallback in a bundled library that pointed to code on an external server. Privacy Guardrail never loaded it, since all its code ships with the extension, but the reference is now removed from the package, and the release build fails if one shows up again. The changes listed under 0.5.1 reach Chrome Web Store users with this version.

## [0.5.1] - Public Beta

- New optional **auto-mode**, off by default. You can switch it on in two places: **Auto-mode** in the review pop-up, or the **Auto-mode** toggle on the popup's Protect tab. With it on, personal data detected in a paste is replaced straight away instead of stopping at the review pop-up. What gets replaced is exactly what the review would have pre-selected. A notice then appears for a few seconds with **Undo**, which puts your original text back, and **Review**, which opens the review for that paste and applies what you confirm. Ignoring the notice keeps the replacement. The notice goes away by itself after a few seconds, and at once when you send the message or delete what was pasted. If something was detected but not replaced — a low-confidence item, or text in a code block you chose to skip — the notice says how many, so nothing detected passes unseen. Detection can still miss things, so read the message before sending it.
- Privacy Guardrail's small on-page notices — the scanning indicator, the status messages after a paste, the copy notice and the new auto-mode notice — now appear centred under the message box you pasted into. They used to be centred on the browser window, so on a chat page with its sidebar open they sat off to one side of the conversation. The review pop-up moves the same way: it now sits over the conversation instead of partly covering the site's sidebar, as far as the window's width allows.
- The reveal banner now comes back by itself if a chat site removes it. The banner sits next to a reply in the site's own page, and a site redrawing a finished reply could drop it, or rebuild the part of the page Privacy Guardrail was watching, after which that reply offered no reveal until the page was reloaded. Privacy Guardrail now checks for missing banners whenever the page changes and puts them back.
- If **Undo** or **Review** on the auto-mode notice cannot change the text in the message box because the site's editor reports an error, the replaced text now stays where it is and the notice says so. Previously that failure passed without any message.
- Fixed ChatGPT replies getting no reveal banner, or more than one, in the layout ChatGPT now serves. The extension now recognises that layout's replies and your own messages, so each reply gets one banner.

## [0.5.0] - Public Beta

- Privacy Guardrail now recognizes a chat by what is on the page instead of by its web address. It used to carry a list of what a conversation's address looks like on each site, and a site quietly changing that shape was enough to lose your replacements — which happened twice in two releases. A replacement is now filed under a conversation when it is actually seen in that conversation's messages, so a site renaming a chat, redesigning its pages, or serving you a different layout no longer costs you anything. This also works on chat sites the extension has no specific knowledge of.
- Placeholders that come back unchanged can now be restored even when Privacy Guardrail has no record of the conversation at all. Previously a chat it had lost track of offered nothing; the worst case is now that placeholders the AI has garbled — different capitalization, missing brackets — are not offered, while intact ones still are.
- Privacy Guardrail now reviews pastes on a chat page even when it no longer recognizes the site's message box, by using the box you actually pasted into. It used to let those pastes through unreviewed. The popup says quietly when it is working this way, so you can tell that something about the site has changed, and the stronger on-page warning is now reserved for pastes that genuinely were not reviewed.
- The reveal banner now appears on replies even when a site has changed how it marks them up, and its count grows as Privacy Guardrail recognizes more of the conversation instead of being fixed at the moment the banner appeared. Reveal never writes into the message box or any other field you can type in.
- Privacy Guardrail no longer stores your original values against a conversation. What it remembers about a conversation is now only which replacements were used in it; the original values live solely in the identity vault, where the options page lets you see and edit them. A conversation recorded against the wrong page can no longer reveal anything.
- With cross-session memory switched off, no original values are written to durable storage at all. They previously went to a store with no way to inspect them, which meant the setting relocated your data rather than stopping it being kept. Restoration still survives reloading a page and moving between conversations for as long as the browser is open, and nothing outlives the browser session.
- Conversations recorded by earlier versions keep working after the update. Nothing is migrated, rewritten or deleted, and conversations broken by the previous address matching start working again as soon as their placeholders are seen on the page.
- Fixed pastes not being reviewed on chat pages whose message box is inside an encapsulated editor, which read as no message box at all.
- Fixed reviewed text being inserted in the wrong place, or lost, when a site rebuilt its page while the review was running. It now goes back to the box the paste came from.
- Fixed replaced values being forgotten on ChatGPT, in the layout ChatGPT now also serves to signed-in users on the desktop. Version 0.4.2 fixed this for the classic layout, but the newer one gives a conversation a web address of a different shape, which the extension did not recognize as a conversation at all. Sending the first message therefore looked like a switch to a different chat: the replacements recorded while composing were discarded instead of moved across, so replies came back with placeholders that could no longer be turned back into your original values. Beyond the missing reveal, this also reset the numbering, so a later paste in the same chat could reuse a label such as the first person placeholder for a different person. Chats started before this fix still have their replacements filed under the "new chat" screen, but they are no longer lost: intact placeholders in those chats are recognized again from the identity vault.
- Fixed Local AI marking the wrong text in a paste, and missing most of a long one. Detected values were located by searching the paste for each fragment the model returned, so a fragment that occurs more than once could be marked at the wrong occurrence, and the surrounding words could be swept in with it. Positions now come from the model's own tokens. Long text was also split by character count rather than by how much the model can read at once, so roughly the last two thirds of a long paste was never scanned; it is now split by what the model actually reads, including a token-limit check on the final inputs when alignment needs a fallback.
- Hardened Local AI span recovery: identifier repairs preserve confident detections, email-domain repairs keep adjacent companies separate, and literal tokenizer control strings no longer shift highlights onto the wrong occurrence. Multiword confidence now considers each word instead of only the opening word.

## [0.4.2] - Public Beta

- Fixed replaced values being forgotten once a new chat got its own address. Starting a chat, pasting something that was replaced and sending it moves the page from the "new chat" screen to the conversation's own URL, and the replacements stayed filed under the screen you left — so after a reload the reply could no longer be turned back into your original values. They now move with the conversation, and switching between existing chats without a page reload loads the right conversation's replacements.
- Fixed the reveal banner missing replies that arrive in bursts. A reply that paused mid-stream for longer than half a second was only inspected up to that pause, and a reply that was still empty when first checked was written off for good — in both cases the replaced values that arrived afterwards were never offered for reveal.
- Fixed Privacy Guardrail not recognizing the message box on ChatGPT when signed out, so no review was offered before pasting. That ChatGPT layout renders the message box as a plain text field instead of the rich editor the extension was built against. Both layouts are now recognized, and pasting keeps the cursor where you left it in either.
- Fixed the de-anonymization banner not appearing on ChatGPT replies in that same layout.
- Fixed chat sites added by a later release staying inactive for existing installs. The list of supported sites is kept in your settings, and once it had been written it was never reconciled with the sites a newer version knows about — so on a newly supported site the toolbar icon stayed inactive and Local AI never warmed up, while pastes were still reviewed. Updating now adds the sites a release brings with it, without dropping anything already in the list.
- Privacy Guardrail now tells you when it cannot find a chat page's message box. Chat sites change their layout, and when one changes enough that the extension no longer recognizes where you type, pastes went through without review while the extension still looked healthy. Pasting into a page it cannot attach to now shows a warning on the page and a status note explaining that pastes there are not reviewed, until reloading the page restores it.
- Privacy Guardrail now tells you when it has switched itself off. If it fails to start on a page, pastes are no longer reviewed for the rest of that page's visit, and it previously gave no sign of this at all — so you could keep pasting while believing you were covered. It now shows a warning on the page and asks you to reload.
- Renamed the **Intercept clipboard** setting to **Intercept copy**. It only ever governed the offer to restore original values when you copy text out of a chat; it never affected the review of text you paste, which follows the master protection toggle. The old name suggested it covered both directions.
- The privacy policy now has a Clipboard Access section spelling out when the extension reads or writes clipboard content, that it holds no clipboard permissions, and that it runs only on the supported chat sites.

## [0.4.1] - Public Beta

- Reduced the packaged extension from about 408 MB to about 167 MB by shipping the optimized Local AI model. Version 0.4.0 added the tooling for this but still packaged the unoptimized model assets.
- The bundled tokenizer is now 5.6 MB instead of 16.8 MB, and the 4-bit model weights 167 MB instead of 433 MB, because the model vocabulary is restricted to Latin, Greek, and Cyrillic scripts and word embeddings are stored as int8.
- Local AI's vocabulary now covers Latin, Greek, and Cyrillic only. Names and addresses written in other scripts, for example Chinese, Japanese, or Arabic, are less likely to be flagged by Local AI. Pattern detection is unchanged.
- Corrected documentation that still described a selectable full-precision (fp16) model. The extension ships a single 4-bit (q4f16) build for both the WebGPU and the CPU/WASM path.

## [0.4.0] - Public Beta

- Fixed ChatGPT paste interception so the local review flow blocks the native paste before the user approves it.
- Reduced the shipped Local AI package size by deduplicating WASM assets, pruning the tokenizer vocabulary, and quantizing embedding weights to int8.
- Added reproducible tooling and documentation for preparing the optimized BardsAI model assets.

## [0.3.2] - Public Beta

- Added terms of use, release legal notices, and packaged legal documents for GitHub release artifacts
- Surfaced legal and support links in the popup and options UI

## [0.3.1] - Public Beta

- Reused the stored system compatibility check for WebGPU detection, avoiding an extra adapter probe that could fail while Local AI loads
- Improved the supported-page status chip: Local AI model load failures now show the underlying error detail, and CPU fallback is surfaced when Local AI is running without WebGPU
- Made content-script runtime messages best-effort so stale page scripts do not surface errors after the extension is reloaded
- Clarified privacy policy and Chrome Web Store listing wording

## [0.3.0] - Public Beta

Version 0.2.4 was an internal version bump that was never published; its changes are included here.

- Reduced Local AI memory use: both WebGPU model files now ship in ONNX external-data format, removing the multi-gigabyte memory spike while the model loads
- Added a GPU model precision choice to the Local AI model picker (popup and options page): a compact 4-bit (q4f16) default that keeps Local AI around 1 GB of RAM while loaded, and a full-precision (fp16) option that uses slightly more RAM and roughly twice the GPU memory
- Switching the model or precision now reloads Local AI immediately so the change takes effect right away
- Added automatic Local AI warmup while active on a supported chat page on capable systems, with options to control retention and the inactivity unload timeout
- Surfaced raw Local AI model labels in debug output
- Migrated toast notifications to the design system
- Updated privacy and legal disclosures

## [0.2.3] - Public Beta

- Added BETA badge to the popup and options page headers
- Filled in Impressum legal notice with provider, project, and DPO contacts
- Adjusted accent color
- Removed the GitHub Actions CI workflow (validation runs locally via `npm run validate:ci`)

## [0.2.2] - Public Beta

- Shortened extension description to fit the Chrome Web Store 132-character limit

## [0.2.1] - Public Beta

- Reframed extension description and popup messaging
- Added Impressum / legal notice link to README

## [0.2.0] - Public Beta

Initial public beta placeholder.

Planned release notes will cover:

- Chrome desktop beta support for ChatGPT, Claude, and Gemini.
- Local assistive PII review before paste.
- Pattern-based detection and optional packaged Local AI detection.
- Local placeholder mapping and restoration support where available.
- Public documentation for privacy, security, support, contribution, and release workflows.

This beta does not guarantee complete detection, prevention of disclosure, or regulatory compliance.
