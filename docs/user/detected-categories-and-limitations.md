# Detected Categories And Limitations

Privacy Guardrail detects a beta set of structured and free-text personal or sensitive data categories before paste.

Supported beta sites:

- `chatgpt.com`
- `chat.openai.com`
- `claude.ai`
- `gemini.google.com`
- `copilot.cloud.microsoft`
- `www.perplexity.ai`
- `chat.mistral.ai`

## Categories

| Group | Categories |
| --- | --- |
| Identity | `PERSON`, `USERNAME` |
| Contact | `EMAIL`, `PHONE`, `ADDRESS` |
| Financial | `CREDIT_CARD`, `IBAN`, `BANK_ACCOUNT`, `SSN` |
| Network | `IP_ADDRESS` |
| Location | `LOCATION` |
| Password | `PASSWORD` |
| Organization | `ORGANIZATION` |
| Low-signal | `URL`, `DATE`, `MISC` |

Low-signal categories can be noisy and may be disabled by default or tuned in settings.

## What Pattern Detection Handles Best

Pattern recognizers are strongest when the text has a stable format, such as email addresses, credit card numbers, IBANs, IP addresses, and some phone numbers.

## What Local AI Helps With

Local AI can help identify context-sensitive spans such as person names, organizations, addresses, locations, usernames, passwords, and miscellaneous sensitive phrases. It can still miss spans or flag harmless text.

## Known Limits

- Detection can miss sensitive content.
- Detection can flag text that is not sensitive in context.
- Ambiguous words, short names, code, tables, and unusual formatting can reduce quality.
- Local AI can be unavailable, slow, or degraded depending on browser and device resources.
- Restoration depends on local placeholder or vault records and may not handle every response rewrite.
- Unsupported sites are outside the first public beta scope.
- Attached files are not reviewed unless you switch on the experimental document upload review, which has limits of its own (below).

## Limits Of Document Upload Review (Experimental)

Document upload review and the Document Sanitizer are experimental. They use the same detection as paste review, applied to files, and add these limits.

**Detection in tables and structured data has not been measured.** The Local AI model was built and tested on ordinary prose and conversation. A CSV column of bare surnames, or a JSON value with no sentence around it, gives it much less to go on. It may miss noticeably more in a `.csv` or `.json` file than in a pasted paragraph, and the review cannot show you what was not found. No figures for this exist yet. Look through a data file yourself before relying on the result.

**Only four formats are reviewed.** `.txt`, `.md`, `.csv` and `.json`. PDFs, Word and Excel files, images, archives, audio and video are not read. The type is decided from the file's extension.

**Size and count.** A file can be at most 1 MB. At most 10 files are reviewed per attach, drop or paste; any beyond that are treated like files that cannot be reviewed. Both numbers are provisional.

**Text encoding.** A file must be UTF-8 (with or without a byte-order mark) or UTF-16 with a byte-order mark. Other encodings, including the Windows-1252 that spreadsheet programs often export, are not guessed at; the file is treated as one that cannot be reviewed. Re-save it as UTF-8 to have it reviewed.

**File pickers the extension cannot see.** The review works by holding a file at the page's own upload control, at a drop, or at a paste. Some pages open a file picker without such a control (in technical terms: a file input that is not part of the page, or `showOpenFilePicker`). A file chosen there reaches the page without review. The extension notices that such a picker was opened and shows a **File not reviewed** warning on the page, but it cannot stop the upload. Files a site imports from a cloud drive or a web address never pass through the browser as a file and are not seen at all.

**Upload controls on the live sites have not been verified.** How ChatGPT, Claude and Gemini wire their upload buttons has not yet been checked page by page, and sites change without notice. Where the extension cannot hand the reviewed file back to the page, or cannot confirm that it arrived, it says so and offers the sanitized copy as a download.

**Field names are left alone by default.** A JSON key or CSV column heading that only Local AI flagged, and that looks like a field name, is shown in the review but not selected. So a JSON object keyed by first names (`{"jordan": …, "maria": …}`) keeps its keys unless you tick them.

**A replaced number becomes text.** If a number in a JSON file is replaced — a phone number or an ID stored as a number — it becomes a text value, because a placeholder is not a number. The file is still valid JSON, and the review tells you, but whatever reads the file later may care.

**Other changes to the file.** A replacement in a CSV cell that would otherwise start with `=`, `+`, `-` or `@` gets a leading apostrophe so a spreadsheet does not run it as a formula. In a Markdown file, a backslash is added after a placeholder where it would otherwise be read as a link. A file whose name contains a replaced value is renamed.

**Synthetic values in data files.** In synthetic replacement mode, a made-up e-mail address in a CSV column cannot be told apart from a real one by anyone who later reads the AI's output.

**Restoring in replies after a reload.** Placeholders that sit only inside an attached file are never shown in the conversation, so the extension has no evidence to file them under that conversation. Placeholders an AI repeats exactly are still restored. What can be lost is the tolerant case: after reloading the page, a placeholder from an attachment that the AI has rewritten (`person 1` for `[PERSON_1]`) and never once repeated exactly may not be offered for restoring. With cross-session memory off, nothing from an attached file can be restored after a reload until the AI has repeated a placeholder exactly.

**A file or paste held back because a placeholder is already in use.** If two tabs replaced different values at the same moment, both can have used the same placeholder, and the vault keeps it for only one of them. When a file you attach would use that placeholder for a value other than the one this tab already used it for, the file is not uploaded, because a reply about it could be restored to the wrong value. You are offered the sanitized copy to save; attach it in a chat in a new tab. A paste is held back for the same reason: nothing is pasted, a notice says why, and the text can be pasted in a chat in a new tab.

**Restoring files.** The Document Sanitizer's restore mode puts back only values held in this browser profile's identity vault. A number that became text on the way out stays text. A CSV cell gets your original value back exactly as it was, without the leading apostrophe that sanitizing adds, so a value such as `+49 30 1234567` or `-12.50` is read by a spreadsheet the way it was in your own file. A synthetic value is replaced wherever it appears as a whole word, including where the AI used that same name or value for something else.

Privacy Guardrail supports local review before sending. It does not guarantee perfect detection, prevention, or regulatory compliance.
