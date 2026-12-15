# Public Beta Smoke Test Checklist

Run this checklist before tagging a public beta release for `git@github.com:dfki-dsa/pii-guardrail-browser-extension.git`. Use only synthetic data. Do not paste real personal data, secrets, private prompts, private responses, or private documents.

## Environment

Record:

- Extension version:
- Git commit:
- Chrome desktop stable version:
- Operating system:
- Build type: model-free / strict BardsAI package
- Local AI state shown by the extension:

Use the same reviewed build artifact that will become the release candidate.

## Synthetic Test Text

Use a short synthetic sample such as:

```text
Please draft a note for Alex Rivera at alex.rivera@example.test. Call +1 415 555 0134 and reference card 4111 1111 1111 1111 only as a fake test value.
```

Replace or extend the sample as needed, but keep all values synthetic.

## Per-Site Matrix

Run the steps below on:

- `chatgpt.com`
- `chat.openai.com`
- `claude.ai`
- `gemini.google.com`
- `copilot.cloud.microsoft`
- `www.perplexity.ai`
- `chat.mistral.ai`

## Steps For Each Site

1. Open the site in Chrome desktop stable.
2. Confirm the extension icon is active for the page.
3. Refresh the site after loading or updating the extension.
4. Paste the synthetic test text into the chat input.
5. Confirm detection starts instead of silently inserting unchecked text.
6. Confirm the cancel path returns control without sending text.
7. Paste again and open the review overlay.
8. Confirm detected spans are visible and categories are understandable.
9. Accept at least one detected span.
10. Ignore at least one detected span for the current paste when multiple spans are available.
11. Confirm placeholders are inserted into the chat input for accepted spans.
12. Confirm ignored spans remain as the original synthetic text for that paste.
13. Submit only if the sample is synthetic and the test account is appropriate for manual validation.
14. Where response restoration is supported, confirm placeholders in the response can be restored from the local map.
15. Confirm the Local AI or degraded-protection state shown by the extension matches the build and system state.
16. Open the page console and extension service worker console.
17. Confirm there are no new extension errors during paste, review, insertion, submission, or restoration.

## Auto-mode Checks For Each Site

Undo and Review change text that is already inside the site's own editor. Automated tests cover
this in a plain browser editor only, so each site has to be checked by hand, and what matters is
what the site **received**, not only what the message box shows.

1. Paste the synthetic test text, switch on **Auto-mode** in the review pop-up, and click **Replace and paste**. Open the extension popup and check that **Auto-mode** is now on in the Protect tab. Do not reload the page.
2. Paste the synthetic test text. Confirm no review overlay opens, placeholders are inserted, and the notice with **Review** and **Undo** appears.
3. Ignore the notice until it fades. Confirm the replacement stays. Submit and confirm restoration still works on the response.
4. Paste again and click **Undo**. Confirm the original text is back. Submit and confirm the site received the original text.
5. Paste a multi-paragraph sample and click **Undo**. Confirm all of it is restored once, with nothing duplicated or left behind.
6. Paste again, click **Review**, untick one item and click **Replace and paste**. Check the message box, then submit and confirm the site received that item unreplaced and the others replaced.
7. Paste again, click **Review**, mark an extra word as personal data and click **Replace and paste**. Submit and confirm the site received that word replaced.
8. Paste again, change one word inside the inserted text by hand, then click **Undo**. Confirm the notice says the original could not be restored and the text is untouched. Paste again and delete the inserted text; confirm the notice disappears within a second.
   - Also paste text with list markers or a bare link (lines starting with `- `, a URL). Confirm the notice stays up even if the editor turns them into a list or link.
   - Paste the same text twice in one draft and click **Undo**. Confirm only the second copy is restored.
9. Paste again, type a question after the replaced text, and confirm the notice stays. Submit, and confirm the notice disappears as the message is sent and the reveal banner appears on a response that repeats a placeholder.
10. Paste again, click **Review**, and click **Restore original**. Confirm the original text is back.
11. Paste again, click **Review**, switch **Auto-mode** off and click **Replace and paste** without changing anything. Confirm the text is unchanged, the next paste opens the review overlay again, and the popup shows **Auto-mode** off.

If step 4, 6 or 7 fails on a site, record it as a release blocker for auto-mode on that site.

## Degraded And Failure Checks

Run at least one validation pass with Local AI unavailable or disabled, if the build supports that state:

- The user sees a clear degraded-protection state.
- The extension does not silently claim full Local AI protection.
- Pattern-based detection still works for obvious synthetic values.
- The user can make an informed paste decision.

## Restoration And Site-Adapter Checks

Restoration no longer depends on knowing each site's conversation addresses,
and every fallback that replaced that knowledge succeeds quietly — see
`docs/adr/0001-conversation-scope-from-evidence.md`. Nothing in the field
reports that a site has moved, so these checks are where it is caught.

### Refresh the captured DOM fixtures

Before tagging, refresh `tests/fixtures/site-dom/` from a live page on each
supported site and run `npm test`. The procedure and the redaction rules are
in `tests/fixtures/site-dom/README.md`. Record the capture date and client
build in the table there.

A fixture that no longer matches is the signal to update the adapter. A
fixture that still matches is the only evidence a release has that the
adapters are current.

### Diagnostic probes

Run these with **Debug** enabled in extension settings, on each supported
site, with the page console open. All of them exist today; the point of the
pass is that a release looks at them.

1. Paste and accept a replacement in a new chat, then send. Confirm a debug
   line reporting tokens moved to the conversation's new address.
2. Reload the page. Confirm the reveal banner still offers the same count.
3. Switch to another conversation and back. Confirm a debug line reporting the
   tab ledger cleared on the switch, and that the reveal banner returns.
4. Set the console to show **Verbose** and look for
   `is on this page but no original is known for it`. Any such line names a
   placeholder the user can see and the extension will not resolve.
5. Open the popup on each site. Confirm it does **not** show the generic-match
   line — that line means the site's markup has moved and the adapter needs
   updating before release.
6. Confirm the page status chip shows no "Message box not recognized" state
   after a paste on any supported site.
7. Check the page console for new extension errors across all of the above.

Record any site where step 5 or 6 fires: that is adapter rot, and it ships as
degraded protection unless the adapter is fixed first.

## Experimental Document Upload & Sanitizer Checks

Document upload review is experimental and off by default (see
`docs/adr/0003-document-upload-guardrail-and-roadmap.md`). The automated
harness (`npm run test:e2e:harness`) runs against fixture pages, not the
sites, and cannot perform a real operating-system file drag. How each site
wires its upload control has not been captured yet (ADR-0003, Phase 0), so
this manual pass is the only evidence a release has about the live pages.
Record what each site actually does, including where a step cannot work.

### Synthetic test files

Create these with synthetic values only:

- `Alex_Rivera_contacts.csv`:

  ```text
  name,email,phone
  Alex Rivera,alex.rivera@example.test,+1 415 555 0134
  Sam Okafor,sam.okafor@example.test,+1 415 555 0177
  ```

- `export.json`:

  ```text
  {"owner": "Alex Rivera", "email": "alex.rivera@example.test", "customer_id": 14155550134}
  ```

- `notes.md` with one line reading `Met Alex Rivera(PM) yesterday`.
- `clean.txt` with no personal data.
- Any small synthetic `.pdf` and any `.png`.

### With the feature off

1. Confirm **Document upload review** is off in the popup's Experimental card
   on a fresh profile.
2. On each site, attach `Alex_Rivera_contacts.csv`. Confirm it attaches exactly
   as without the extension: no scan, no review, no notice.
3. Confirm paste review of text still behaves as in the steps above.

### With the feature on — run on each site

Switch on **Document upload review**, reload the site, and record the result
per site.

**Picker attach**

1. Attach `Alex_Rivera_contacts.csv` with the site's upload button.
2. Confirm a scanning indicator appears and the file does not show as attached
   yet.
3. Confirm the review opens and lists each identity once with a count. On a
   build with Local AI, confirm the name in the file name is listed with a
   **Filename** label and the header shows the new file name; on a model-free
   build only the e-mail addresses and phone numbers are expected. If a column
   heading is flagged, confirm it carries the **Column header** label.
4. Choose **Replace and upload**. Confirm the file appears attached **exactly
   once**, under the name the review announced.
5. Where the site lets you open or preview the attachment, confirm it holds
   placeholders and none of the synthetic originals.
6. Confirm the notice reports the number of items replaced. If it instead says
   it could not confirm the attachment, record that for this site and check by
   eye that the file is attached once.
7. Attach `clean.txt`. Confirm it attaches without a review and the notice says
   no personal data was found.
8. Attach `export.json`. If the `customer_id` number is flagged, select it and
   confirm the review announces a number-to-text change. If it is not flagged,
   add it with **Text the scan missed** and confirm the same. Confirm the
   result is valid JSON and that the `owner` and `email` keys are unchanged.
9. Attach `notes.md` and replace the name (add it by hand on a model-free
   build). Save or inspect the result and confirm the placeholder is followed
   by a backslash: `[PERSON_n]\(PM)`.

**Drag and drop**

10. Drag `Alex_Rivera_contacts.csv` from the file manager onto the composer.
    Confirm it is held, reviewed, and attached once after **Replace and
    upload**.
11. Select some text on the page and drag it into the composer. Confirm that
    dragging plain text (no file) behaves as it does without the extension.
12. If the site has more than one drop area (for example a project-files
    pane), drop there too and record what happens. A sanitized-copy download
    offer instead of an attachment is acceptable; the original attaching is
    not.

**File paste**

13. Copy `Alex_Rivera_contacts.csv` in the file manager and paste into the
    composer. Confirm the file is reviewed and the composer does not receive
    the bare file name as text.
14. Copy cells from a spreadsheet and paste. Confirm the text goes through the
    normal paste review and no file prompt appears for the picture of the
    cells.
15. Paste a screenshot. Confirm the unsupported-image prompt appears.

**Unsupported files**

16. Attach the `.pdf`. Confirm the prompt names the file and says it cannot be
    reviewed, with **Upload without review** and **Cancel**.
17. Choose **Cancel**. Confirm nothing is attached.
18. Attach it again, choose **Upload without review**. Confirm it attaches once
    and the notice says it was not sanitized. Confirm no wording calls it clean.
19. Attach the `.png`. Confirm the prompt's remember option refers to images,
    tick it, and confirm the choice appears under **Images** on the options
    page without changing the choice for documents.
20. Set **Documents that cannot be reviewed** to **Don't upload** on the
    options page and confirm the `.pdf` is then refused without a prompt.

**Cancel and failure**

21. Attach `Alex_Rivera_contacts.csv` and press **Cancel** in the review.
    Confirm nothing is attached, the site's drop overlay (if any) is closed,
    and no identity was added to the vault.
22. Attach a larger synthetic text file and press **Cancel** or Esc during the
    scan. Confirm nothing is attached.
23. Choose **Upload original** in a review. Confirm the unchanged file attaches
    once and the notice says it was uploaded as it is.
24. Attach several files at once, cancel one in its review, approve another.
    Confirm only the approved and clean files attach, together.
25. Press Send while a review is open. Confirm the message goes without the
    attachment.

**Detached file picker**

26. Note for each site whether the upload button opens a picker that the
    extension holds (steps 1–4 work) or one it cannot see.
27. Where it cannot, confirm the **File not reviewed** chip appears on the page
    after the picker opens, and record the site as "picker not reviewable" in
    the result. This ships as a known gap for that site, with drag and drop and
    the Document Sanitizer as the working routes.

**Consoles**

28. Check the page console and the service worker console across all of the
    above. Confirm no new extension errors and that no file contents appear in
    the logs with **Debug** enabled.

### Document Sanitizer (options page) — run once

1. Open the popup's Settings tab and choose **Open Document Sanitizer**.
   Confirm the options page opens at the Document sanitizer card.
2. Drop `Alex_Rivera_contacts.csv` on the card. Confirm the same review
   appears, with **Download sanitized file** and no "Upload original".
3. Download. Confirm the saved file holds placeholders, keeps its three columns
   and three rows, and — if the name in the file name was selected — carries
   the placeholder in its own name.
4. Confirm the identities appear in the Vault card.
5. Select **Restore placeholders in a file**, drop the file saved in step 3,
   and confirm a `.restored` copy is saved whose contents match the original
   file.
6. Edit a copy of the sanitized file so one placeholder reads `person 1`
   (lower case, a space, no brackets) and restore it. Confirm it is restored.
7. Drop the `.pdf` and the `.png`. Confirm each is refused with a reason and
   nothing is saved.
8. With cross-session memory off, confirm the card warns that replacements
   cannot be restored later, and that restore mode refuses to run.

### Record

For each site: picker held (yes / no / chip shown), drop held, file paste
held, attachment confirmed by the extension (yes / "couldn't confirm"),
attached exactly once (yes / no), and any step where the original reached the
page without an explicit choice. That last one blocks the feature for the
site.

## Local AI Release Readiness Matrix

These checks are blockers for the public beta and pair with the automated
suite in `tests/release/local-ai-release-readiness.test.ts`. Reproduce each
scenario on a loaded extension build and confirm the documented surface.

| Scenario | Setup | Expected popup status | Expected page chip / banner | Detection invariant |
|---|---|---|---|---|
| Successful warmup | OK tier, WebGPU available, Local AI on | No status pill (quiet OK) or "Local AI ready" | No degraded chip | Local AI + pattern spans visible in review overlay |
| Failed warmup | Inject load failure via Debug System Check | "Local AI failed to load" with Retry | "Local AI model failed to load" with retry guidance | Pattern detection still runs; no silent unchecked paste |
| Retry after failure | Use options-page Retry button | Transitions to loading → ready (or back to failed with new reason) | Chip clears after successful retry | After ready, full Local AI + pattern detection resumes |
| CPU/WASM fallback | Force WebGPU off, allow model to load | "Local AI is running on CPU" warning | "Local AI is running on CPU" | Detection proceeds, slower than usual is acceptable |
| Auto-disable on critical memory | Simulate critical tier on first install | "Low memory protection mode" critical | "Low memory protection mode" after the one-time modal | Pattern detection remains active; Local AI is off |
| Local AI off by user choice | Toggle Local AI off in popup or options | "Local AI detection off" info | "Pattern detection only" | Pattern detection remains active; no model load occurs |

For each scenario also confirm:

- The popup never claims full Local AI protection while Local AI is off,
  auto-disabled, failed, or in CPU/WASM fallback.
- The supported-page chip surfaces the same degraded state where applicable.
- No NER model fetch or load is triggered when Local AI is off.
- The service worker and offscreen consoles show no new errors.

## Result

For each supported site, record:

- Pass/fail.
- Local AI state.
- Any console errors.
- Any unsupported DOM or paste behavior.
- Whether the issue blocks public beta release.

Public bug reports must use synthetic or sanitized reproduction steps only.
