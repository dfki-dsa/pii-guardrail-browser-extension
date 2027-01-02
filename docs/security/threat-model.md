# Threat Model

Privacy Guardrail is a public beta Chrome extension for local, assistive PII review before text is pasted into supported LLM chat apps. This document describes the intended security and privacy boundary for the public source at `git@github.com:dfki-dsa/pii-guardrail-browser-extension.git`.

It also covers the experimental, opt-in document upload review (`.txt`, `.md`, `.csv`, `.json`) and the Document Sanitizer on the options page. Their design, and the reasoning behind the boundaries below, is in `docs/adr/0003-document-upload-guardrail-and-roadmap.md`. Statements about them are marked "document review".

## Assets

The extension handles:

- Clipboard text being pasted into supported chat inputs.
- Document review: the contents and names of files the user attaches, drops or pastes on a supported site while document upload review is on, and of files the user opens in the Document Sanitizer.
- Document review: the sanitized copies built from those files, held in memory until they are handed to the page or saved by the user.
- Document review: a larger identity vault. One data file can add thousands of records in a single action.
- Detected entity spans and category labels.
- Placeholder maps used to replace sensitive text with stable placeholders.
- Identity vault records used for consistent local placeholder restoration.
- Local settings, allow/block lists, Local AI state, and feedback/correction records when enabled.
- Packaged WASM, ONNX Runtime Web, and local model assets.

These assets should remain local to the browser profile unless the user deliberately exports or shares sanitized information outside the extension.

## Trust Boundaries

### Extension Pages

The popup, options page, background service worker, and offscreen document run as extension pages. They can use extension storage and message passing. Extension pages must not add telemetry, analytics, automatic crash uploads, remote feedback upload, or remote model inference without a new privacy and security review.

### Content Scripts

Content scripts run on the supported beta sites:

- `chatgpt.com`
- `chat.openai.com`
- `claude.ai`
- `gemini.google.com`
- `copilot.cloud.microsoft`
- `www.perplexity.ai`
- `chat.mistral.ai`

They should limit interaction to supported chat UI behavior needed for paste interception, review display, placeholder insertion, page status, and restoration where supported.

Document review adds one more behavior, and only while the user has switched it on: holding files at the page's file input, at a drop, or at a paste, and handing reviewed files back through the page's own file input.

- Original file bytes are read in the content script and stay there. They are decoded, parsed and rebuilt in memory. They are not written to extension storage and not sent to any extension page.
- Only the text to be scanned crosses to the offscreen document, in windows, over the same local `DETECT_PII` message path a paste uses.
- What is written to storage is what a reviewed paste writes: identity vault records for the values the user approved, and the conversation's placeholder list. Vault changes are made on a copy and saved only after the rebuilt file passed its structure check.
- The page receives the sanitized file, the original by an explicit user choice, or nothing. A scan error, a rebuild that would change the file's structure, or no usable file input all end with nothing uploaded.
- Before settings are known, and whenever the feature or master protection is off, the listeners do nothing and uploads pass through untouched.
- The upload guard itself does not log file contents, with or without debug logging. The detection pipeline it calls logs what it logs for a paste.
- The upload guard never touches the network layer. It does not wrap or observe the page's requests.

The Document Sanitizer runs on the options page, an extension page. It reads a file the user picks there, scans it over the same local message path, and saves the result with a download link. It involves no content script, no supported site, and no new permission.

### Page Context Script

The clipboard interceptor includes a page-world script where needed to observe paste behavior. Treat this boundary as exposed to page behavior: only pass the minimum data needed, validate messages, and avoid trusting page-provided state for security decisions.

Document review adds an observe-only detector to this same script. It notices when the page opens a file picker the content script cannot hold — a file input that is not in the document, or `showOpenFilePicker()` — by calling the browser's original method first and then posting a fixed two-field notification. The notification carries no file name, no file content and no reference to a file. The detector never blocks, delays or alters the picker. It is installed on the supported sites whether or not document upload review is on; the content script ignores the notification unless it is. Because the notification travels as a page message, the page itself can forge or suppress it: a forged one shows a warning the user did not need, a suppressed one hides a warning. Neither exposes data, and the warning must not be relied on as proof that a page has no such picker.

No file handling takes place in the page world. Whether to hold such pickers there is an open question of ADR-0003; it would put file handling in the context this section calls exposed to page behavior.

### Local Model Runtime

Transformer NER runs locally using packaged model and ONNX Runtime Web assets. The release package should include reviewed local assets. Runtime code must not fetch a remote model or send model input to a remote service.

## In Scope Threats

- Accidental upload of pasted text, prompts, responses, detected entities, identity maps, vault data, feedback logs, or model input.
- Overbroad extension permissions or host access.
- Unsupported-site behavior being mistaken for supported beta protection.
- Silent Local AI degradation that leaves users with weaker detection without a clear state.
- Unsafe public issue reports containing real personal data, secrets, prompts, responses, or private documents.
- Supply-chain and license risk from bundled model/runtime assets.
- Extension storage exposure through browser profile compromise or local machine compromise.

Document review:

- An upload path the guard does not see, with the user believing the file was reviewed.
- A scan failure presented as a clean result, so that an unscanned file is uploaded and called clean.
- A sanitized file that is structurally broken, or whose replacement text changes what the file means: a replacement read as a spreadsheet formula, two JSON keys collapsing into one, a placeholder read as a Markdown link.
- An unsupported file (PDF, Office document, image, oversized or undecodable text) passing as reviewed.
- Personal data in the file name.
- A reviewed file attached twice, or the original attached alongside the sanitized copy, because a hand-back was retried.
- Hostile or pathological input files: very deep JSON nesting, enormous cells, malformed quoting, binary content with a text extension.
- A vault write for a file that was then never uploaded.

## Non-Goals

Privacy Guardrail does not claim to:

- Prevent every sensitive-data disclosure.
- Provide legal or regulatory compliance.
- Protect against a compromised browser, operating system, Chrome profile, or malicious extension with broader permissions.
- Protect content after the user sends it to a third-party site.
- Support generic/custom sites in the first public beta.
- Replace organizational data-loss prevention controls.

Document review does not claim to:

- Defend against a supported site that deliberately evades the hold. The page controls its own DOM and could read a file through a path built to avoid these listeners. The guard protects against accidental disclosure on a cooperative page.
- Review files a site obtains through a cloud-drive connector or a URL import. They never pass through the browser as a file.
- Review folders, archives, audio or video, or — in this phase — PDFs, Office documents and images. These are held and the user is asked; they are never reported as reviewed.
- Redact a document in any legal or forensic sense. It replaces values in text files.
- Cover what the user types or pastes after a file is attached. Pasted text is covered by paste review; typed text is not reviewed.

## Controls

- Local deterministic detection runs through the bundled Rust/WASM engine.
- Local transformer detection uses packaged assets when available.
- The public beta support scope is limited to Chrome desktop stable and the supported sites listed above.
- Public docs and issue templates require synthetic or sanitized examples.
- Sensitive security/privacy reports are routed through `SECURITY.md`.
- Generated model assets, local model sources, local test corpora, and private planning docs are excluded from Git.
- Release validation must include permission review, source-boundary review, model-free checks, strict model-asset checks, manual site smoke tests, and package review.

Document review:

- Off by default, subordinate to master protection, and added without any change to `manifest.json`. `npm run check:permissions` and `npm run check:privacy-boundary` run unmodified.
- Fail closed: the outcomes "scanned, nothing found", "scan failed" and "scanned by patterns only" are kept apart end to end, and only the first uploads the original without asking.
- A file is rebuilt by splicing replacements into the original text, then parsed again; an output that does not have the original's structure is not offered for upload.
- CSV replacements cannot introduce a formula trigger; Markdown placeholders cannot form a link; colliding JSON keys block the file.
- One hand-back route per action, chosen before dispatch, and no second attempt. An attachment that cannot be confirmed from the page is reported as unconfirmed, with the sanitized copy offered as a download.
- Unsupported files are held and asked about, with separate remembered choices for images and documents. Wording says "not reviewed", never "clean".
- Parsers are iterative and bounded by a 1 MB file limit and a 10-file limit per action.
- A page that opens an unreviewable file picker gets a visible warning.

## Residual Beta Risks

- Detection can miss sensitive content or flag harmless content.
- Supported sites can change their DOM or paste behavior without notice.
- Local AI may be unavailable on some systems or may fall back to slower CPU/WASM execution.
- Local storage persists in the browser profile until the user clears it or the extension removes it.
- Model/runtime dependencies may require renewed license and provenance review before each public release.
- Manual Chrome Web Store upload can select the wrong artifact unless the package checksum is checked against the GitHub pre-release.

Document review (experimental):

- Detection quality on tabular and structured data is unmeasured. The NER model was trained and tested on prose and dialogue; recall on CSV and JSON may be materially lower than on a paste, and the review cannot show what was not found.
- How the supported sites wire their upload controls has not been verified on the live pages (ADR-0003, Phase 0). The automated checks run against fixture pages, not the sites.
- Sites can change their upload wiring without notice, as they change their composer.
- Re-injection relies on the page accepting synthetic `input` and `change` events, and success can be confirmed only where the site shows the file name.
- A page that uses only a detached file input or `showOpenFilePicker()` is warned about, not protected.
- Identifier-shaped JSON keys and CSV headers found only by NER are left unselected. A map keyed by bare first names keeps its keys unless the user selects them.
- The paste precedence rule (which clipboards belong to the file guard and which to text review) rests on what operating systems put on the clipboard, which has not been checked.
- A number-to-text change in JSON, an apostrophe-guarded CSV cell, or a renamed file may matter to what the user asked the model to do.
- Tokens that exist only inside an attachment are not rendered in the transcript, so they are not filed under the conversation's final address until the model echoes one verbatim. Tolerant restoration of mangled tokens after a reload can be lost for them.
- Vault growth: the vault is one storage item rewritten whole on each save, with no `unlimitedStorage` permission. Large data files can approach that ceiling.
- Size and count caps (1 MB, 10 files) are placeholders, not set from measured scan times.
- The sanitized copy offered as a download leaves the extension's control once saved.
