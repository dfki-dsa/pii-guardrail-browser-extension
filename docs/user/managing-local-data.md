# Managing Local Data

Privacy Guardrail stores its data in Chrome extension local storage for your browser profile. The project does not collect this data.

## What May Be Stored

Depending on enabled features and usage, local storage can include:

- extension settings
- placeholder maps for supported conversations
- identity vault records
- replacement mode choices
- allowlist and blocklist entries
- local feedback or correction logs

This data can include original sensitive text because placeholder restoration needs a local mapping from placeholders or synthetic values back to the original value.

## Identity Vault

The identity vault keeps consistent replacements across supported conversations and providers. For example, the same name can resolve to the same placeholder or synthetic value on `chatgpt.com`, `chat.openai.com`, `claude.ai`, and `gemini.google.com`.

Vault records are stored locally in the browser profile. They are not placed in Chrome sync storage by this project.

## Documents (Experimental)

When you use the experimental document upload review or the Document Sanitizer, the file is read into memory on your device, scanned there, and released when the review ends. **File contents are not written to extension storage** — not the original, not the sanitized copy, and not the file name. Nothing about the file is uploaded by the extension.

What is stored is the same as after a reviewed paste, and nothing more:

- an identity vault record for each value you approved for replacement (the original value and its placeholder or synthetic value), when cross-session memory is on
- the list of replacement placeholders used on that chat page, so they can be restored there
- any allowlist or blocklist entry you added from the review
- your remembered choice for files that cannot be reviewed

Values you left unticked, and everything else in the file, are not stored anywhere.

A sanitized copy is saved to disk only when you choose **Save sanitized copy** or **Download sanitized file**. It then goes to your browser's download folder like any other download, outside the extension, and is yours to delete.

**A data file can add many vault records at once.** A contact export with a thousand different names adds a thousand identities to the vault in one step. The review shows how many new identities it will add and asks you to confirm separately above 200. The options page shows how many identities the vault holds, and you can remove records there. The vault has no fixed size limit, but it is kept as a single item in the browser's local extension storage, which is limited, so very large vaults are worth pruning.

With cross-session memory switched off, nothing from a reviewed upload is kept beyond the browser session, as for pastes. Replacements made in the Document Sanitizer are then not kept at all and cannot be restored later.

## Feedback Logs

When correction or feedback features are enabled, the extension may keep local records used to adjust detection behavior. These records are local and are not used for training by this project unless you separately create and contribute a sanitized sample outside the extension.

## Clearing Local Data

Use the extension options page for available controls such as clearing feedback, clearing stored mappings, or managing vault records. Removing the extension from Chrome also removes extension-owned local storage for that browser profile.

Before sharing screenshots, bug reports, logs, or exported diagnostics, remove real personal data, secrets, private prompts, private responses, and private documents.

## Export Concepts

Future diagnostics may exist as user-initiated local exports. An export should only leave your browser after you deliberately create it and choose to share it. Public issue reports should use synthetic or sanitized examples.
