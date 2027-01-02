# How To Use Privacy Guardrail

Privacy Guardrail reviews pasted text locally before it is inserted into a supported LLM chat page.

Supported beta sites:

- `chatgpt.com`
- `chat.openai.com`
- `claude.ai`
- `gemini.google.com`
- `copilot.cloud.microsoft`
- `www.perplexity.ai`
- `chat.mistral.ai`

## Paste Review

1. Copy text you want to paste.
2. Paste into a supported chat input.
3. If the paste is long enough to scan, Privacy Guardrail checks it locally.
4. Review the detected spans before insertion.
5. Keep the spans you want anonymized and ignore spans you do not want changed.
6. Confirm the reviewed paste.

When no supported span is found, the extension allows the paste without showing the full review overlay.

## Auto-mode

If you paste often and do not want to confirm each time, you can have detected items replaced automatically. It is off by default, and there are two places to switch it on:

- In the review overlay, switch on **Auto-mode**. It takes effect straight away; the paste you are looking at is still yours to confirm.
- In the extension popup, on the **Protect** tab, switch on **Auto-mode**.

Both are the same setting, and either switch turns it off again. The small **i** next to each explains what on and off do.

With auto-mode on:

1. Paste into a supported chat input as usual.
2. Detected items are replaced straight away, with no review overlay. The items replaced are the ones the review would have pre-selected, so text inside code blocks you chose to skip is left alone.
3. A notice appears for a few seconds. It says how many items were replaced and, if anything was detected but left as it was (for example a low-confidence item, or text in a code block you chose to skip), how many were not:
   - **Undo** puts your original text back. Nothing is replaced.
   - **Review** opens the same review overlay for that paste. **Replace and paste** applies whatever you ticked, unticked or marked to the text in the message box; if you changed nothing, it leaves the text as it is. **Restore original** puts your original text back.
   - The **×** closes the notice and keeps the replacement.
4. If you ignore the notice, the replacement stays.

The notice disappears as soon as you send the message or delete what was pasted. Typing before or after the pasted text keeps it. Undo and Review only work while the replaced text is still in the message box as it was inserted; if you have edited inside it, they tell you that nothing was changed.

Auto-mode acts on pasted text only, and detection can miss things or replace something harmless. Read the message before you send it.

## Placeholders

Accepted spans are replaced with typed placeholders such as:

```text
[EMAIL_1]
[PERSON_1]
[CREDIT_CARD_1]
```

The placeholder map is stored locally so that supported responses can be restored later. Placeholder numbering is stable for the local identity vault where the same original value is reused.

## Ignoring Detections

The review UI lets you ignore a detection for the current paste when it is not sensitive in context. Ignored text is pasted unchanged.

For repeated false positives, use the extension settings to add allowlist entries or adjust category sensitivity.

## Restoration

On supported chat pages, Privacy Guardrail watches model responses for placeholders and restores known originals locally where supported. Restoration depends on the local placeholder or vault record still being available. If the model rewrites a placeholder heavily, restoration may be incomplete.

## Canceling A Scan

If a scan is taking too long, use the cancel control. Depending on your settings, the extension may ask whether to paste the original text or drop the pending paste.

## Document Upload Review (Experimental)

By default Privacy Guardrail reviews pasted text only. A file you attach is not reviewed unless you switch this feature on. It is experimental and off by default.

### Turning It On

Open the popup, go to **Settings**, and switch on **Document upload review** in the **Experimental** card. The same switch is on the options page under **Document upload review**. It follows the master protection toggle: with protection off, files are not held.

### What Is Reviewed

Four text formats are reviewed:

- `.txt` — plain text
- `.md` — Markdown
- `.csv` — comma-, semicolon-, tab- or pipe-separated tables
- `.json` — JSON

A file must be at most 1 MB and written in UTF-8, or in UTF-16 with a byte-order mark. Up to 10 files are reviewed per attach, drop or paste.

### Attaching A File

1. Attach a file with the site's upload button, drag it onto the page, or paste a copied file.
2. Privacy Guardrail holds the file and scans it on your device. A large file is scanned in parts and the indicator shows which part it is on. **Cancel** stops the scan and uploads nothing.
3. If nothing is found, the original file is attached and a notice says so.
4. If something is found, a review opens.
5. Choose **Replace and upload**, **Upload original**, or **Cancel**. Cancel uploads nothing.

Several files attached together are reviewed one after another and attached together at the end. A file you cancel is left out.

### The Review

The review does not show the whole file. It shows one row for each identity it found — one row for `Jane Doe` however many times the name occurs — with a count and a few short excerpts. Untick a row to leave that value as it is everywhere in the file.

The top of the review states:

- the file name, and the new name if the name itself is being changed
- how the file was read: as a table or JSON structure, or as plain text
- whether Local AI took part, or only pattern detection — in which case names, places and addresses were not checked
- whether replacements are placeholders or synthetic values
- how many new identities will be added to your identity vault

Some rows carry a label:

- **JSON key — changes schema** and **Column header**: the value is the name of a field or a column, not data. Rows like this that only Local AI flagged, and that look like field names, start unticked. Replacing one renames the field in the file.
- **Filename**: the value is in the file's name.
- **Split across cells**: a detection ran across two cells and was divided between them.
- **Number → text**: a number in JSON that will become text if replaced.

If the scan missed something, type it into **Text the scan missed** and choose **Replace everywhere**. Every occurrence in the file is replaced, not only the first. **Never flag** on a row adds that value to your allowlist.

If a review would add more than 200 new identities to the vault, you are asked to confirm that separately.

### What Happens To The File

Only the values you approved change. Everything else — layout, quoting, line endings, key order, big numbers, the text encoding — stays as it was. After replacing, the extension reads its own result back and checks that it still has the structure of the original. If it does not, the file is not uploaded and you are told why.

A `.csv` or `.json` file that cannot be read as a table or as JSON is reviewed as plain text instead. The review says so, and replacements in it are always placeholders.

### Files That Cannot Be Reviewed

PDFs, Word and Excel files, images, files over 1 MB, and text in other encodings are not reviewed. With document upload review on, such a file is held and you are asked: **Upload without review** or **Cancel**. You can have the choice remembered, separately for images and for other files, and change it later on the options page.

A file uploaded this way goes to the site exactly as it is. The extension says it was not reviewed; it does not say it is clean.

### When The File Could Not Be Attached

After the review, Privacy Guardrail hands the file to the page through the page's own upload control, or on Gemini by pasting it into the chat input field, and then looks for the file's name on the page.

- If it cannot tell which upload control to use, nothing is uploaded and you are offered **Save sanitized copy**. Attach the saved copy yourself.
- If it handed the file over but cannot see the name on the page, it says it could not confirm the attachment and offers **Save sanitized copy**. Check the page before sending. It does not try a second time, because a second attempt after a first that worked would attach the file twice.

### When A Page Cannot Be Reviewed

Some pages open a file picker that an extension cannot see. When that happens with document upload review on, a **File not reviewed** warning appears at the bottom left of the page. A file chosen in that picker is uploaded as it is. Drag the file onto the page instead, or use the Document Sanitizer below first.

## Standalone Document Sanitizer (Experimental)

The options page has a **Document sanitizer** card. It works without any chat site, so it also covers sites the extension does not support and pages where the in-page review cannot see the file picker. Open it from the popup's **Settings** tab with **Open Document Sanitizer**, or scroll to it on the options page.

### Sanitizing A File

1. Leave **Replace personal data** selected.
2. Drop one `.txt`, `.md`, `.csv` or `.json` file on the card, or choose it with **Choose file**.
3. Review the result. It is the same review as for an upload.
4. Choose **Download sanitized file**. The sanitized copy is saved through your browser's normal download.
5. Attach the saved copy wherever you need it.

The file is read and scanned on your device. Nothing is uploaded.

If cross-session memory is switched off, replacements made here are not kept, so they cannot be restored later. The card says so when that is the case.

### Restoring Placeholders In A File

When an AI gives you a file that still contains placeholders or synthetic values — a summary, an edited table — you can put your original values back:

1. Select **Restore placeholders in a file**.
2. Drop the file on the card.
3. A copy with your original values restored is saved with `.restored` added before the extension, for example `summary.restored.md`.

Restoration uses your identity vault, so it needs cross-session memory to be on, and it only knows values that were replaced in this browser profile. Placeholders an AI has lightly rewritten, such as `person 1` for `[PERSON_1]`, are recognized too. The restored file contains personal data again; treat it accordingly.

Privacy Guardrail is an assistive beta tool. Review the final text yourself before sending it.
