# Privacy Policy

This privacy policy describes how the **Privacy Guardrail** Chrome extension processes
personal data, in accordance with Articles 13 and 14 of the EU General Data Protection
Regulation (GDPR).

Privacy Guardrail is a public-beta Chrome extension that helps you **detect, review, mark,
replace, and later restore** personal data in text *before* you paste it into supported
large-language-model (LLM) chat applications and, as an experimental feature you switch on, in
text files before you attach them. It runs **locally in your browser**. It is an **assistive
tool only and does not guarantee** that all sensitive content will be detected, marked, or
removed. You remain responsible for reviewing text before you send it.

The extension does **not** anonymize data in a legal sense. It assists you in identifying and
substituting personal data; the result may still allow re-identification.

## 1. Controller (Verantwortlicher)

The controller responsible for the extension within the meaning of Art. 4(7) GDPR is:

Deutsches Forschungszentrum für Künstliche Intelligenz GmbH (DFKI)
Trippstadter Str. 122
67663 Kaiserslautern, Germany
Tel.: +49 631 20575 0
Email: info@dfki.de

Geschäftsführung: Prof. Dr. Antonio Krüger, Helmut Ditzer
Registergericht: Amtsgericht Kaiserslautern, Registernummer: HRB 2313
VAT ID: DE 148 646 973

Project contact: Department Data Science and its Applications (DSA), DFKI —
Prof. Dr. Sebastian Vollmer, sebastian.vollmer@dfki.de

See the [Impressum](IMPRESSUM.md) for the full legal notice.

## 2. Data Protection Officer

You can reach the DFKI Data Protection Officer at:

Tel.: +49 631 20575 0
Email: datenschutz@dfki.de

## 3. Purposes of Processing

The extension processes data on your device for the following purposes:

- **Local detection** of personal data in text you paste or enter on supported sites.
- **Local review of documents** in text files (`.txt`, `.md`, `.csv`, `.json`) that you attach on
  a supported site with the experimental **Document upload review** setting switched on, or that
  you give to the **Document sanitizer** on the extension's options page: detecting, reviewing,
  and replacing personal data in them, and, in the sanitizer, restoring original values in a
  file. See §6.
- **Review and marking** of detected items so you can decide what to keep, replace, or ignore.
- **Replacement** of selected items with placeholders or synthetic substitutes. If you switch on
  the optional **auto-mode**, detected items are replaced as soon as you paste, without
  asking first; you can undo this or open the review from the notice that follows.
- **Restoration** of original values in responses, where you have chosen to do so.
- **Storing your settings** and the **placeholder/value mappings** needed to perform the
  replacement and restoration you requested.

## 4. Legal Basis

- **Art. 6(1)(b) GDPR** (performance of a function you request): the extension processes the
  text and files you provide in order to carry out the detection, replacement, and restoration
  that you explicitly initiate.
- **Art. 6(1)(f) GDPR** (legitimate interests), where relevant: enabling you to reduce the
  amount of personal data you disclose to third-party AI services, and operating a functional,
  secure research prototype. All processing remains local to your device.

Because all processing happens locally on your end device and DFKI does not receive any of the
processed content, DFKI does not act as a controller over the substance of the text you process.

## 5. Recipients & Non-Transmission

DFKI does **not** receive, store, or evaluate user content from the extension. In particular,
the extension does **not** transmit user content, prompts, responses, detection results,
placeholder mappings, identity-vault data, local feedback records/logs, or model input to DFKI
or to DFKI-operated/project-operated servers. There is no telemetry back-channel.

Voluntary reports you submit outside the extension, for example through GitHub Issues or by
email to `pii@dfki.de`, are separate from extension operation and contain only what you choose
to send.

Privacy Guardrail does **not** include:

- telemetry
- analytics
- automatic remote feedback collection
- automatic crash report upload
- upload of clipboard content
- upload of the contents or names of files you attach or sanitize
- upload of prompts or responses
- upload of detected entities
- upload of identity maps or vault data
- upload of local feedback logs
- upload of model input

Detection runs in the browser using local deterministic recognizers and, where available, a
local AI/NER model packaged with the extension. Pasted text and the contents of reviewed files
are **not** sent to any remote inference service by the extension.

## 6. Clipboard and File Access

Because the extension works on text you copy and paste, this section describes precisely when
and how it accesses clipboard content. Access to files, which happens only if you switch on an
experimental feature or use the Document sanitizer, is described at the end of this section
under **File access**.

**No clipboard permissions.** The extension's manifest requests neither the `clipboardRead` nor
the `clipboardWrite` browser permission. Those permissions are what would allow an extension to
read the clipboard's contents on demand. Without them, the extension only ever sees clipboard
text that the browser itself hands to the page during a copy or paste you perform, and only
writes to the clipboard when you click one of its buttons (see below). It cannot read your
clipboard in the background, on a schedule, or while you are on any other website.

**Where it runs.** The extension's page scripts are injected **only** on the supported chat sites
listed in §7 (`chatgpt.com`, `chat.openai.com`, `claude.ai`, `gemini.google.com`). On every other
website, no extension code runs at all and no clipboard content is accessible to it.

**When clipboard text is read.** On the supported sites only, and only as part of an action you
perform yourself:

- **When you paste.** If you paste into the chat input field of a supported site, the extension
  reads the pasted text from the paste event itself (`ClipboardEvent.clipboardData`), which the
  browser hands to the page for that single event. Pastes into other fields on the page are
  ignored, as is pasted text shorter than 10 characters. The text is then processed locally for
  detection and presented to you for review. If you have switched on **auto-mode**, detected
  items are instead replaced straight away and a notice lets you undo the replacement or open
  the review.
- **When you copy.** If the **Intercept copy** setting is enabled, then when you copy text on a
  supported site the extension inspects the copied text for placeholders it inserted earlier, so
  that it can offer to restore the original values. It takes that text from the copy event or
  from the current page selection. To catch copies triggered by the website's own buttons, a
  small script on those sites also observes clipboard writes that the site itself makes and
  reports them to the extension. That script is part of the page scripts injected on those sites
  and is always present there; when interception is off, the extension discards what it reports
  without inspecting the text.

The extension does not poll or monitor the clipboard between these events. What it keeps
afterwards is limited to the local storage described in §9: the placeholder ↔ original-value
mappings needed for restoration, and, if you correct a detection while reviewing, that item's
text together with up to 20 characters of the surrounding text on either side, kept in the local
feedback log. Both stay on your device.

**When clipboard text is written.** The extension writes to the clipboard only when you click a
button it has put on the page, and only with text in which placeholders have been restored to
their original values. There are two such buttons: **Replace with originals** in the notification
shown after you copy, and **Copy** in the banner above a response that contains restored values.
If you do not click either, nothing is written. These writes require no clipboard permission
because they happen in the page in direct response to your click, in the same way a website's own
copy button works.

**How to switch it off.** The copy-side behavior is controlled by the **Intercept copy** setting.
Reviewing what you paste is controlled by the master protection toggle. Whether detected items
are shown to you for review or replaced automatically is controlled by the **auto-mode**
setting, which is off unless you turn it on. With master protection
switched off, the extension no longer reviews what you paste, no longer inspects what you copy,
and stores nothing further. The page-world observer described above remains installed on the
supported sites, because it is part of the page scripts injected there, but nothing in the
extension acts on what it reports. What it reports travels only as a message within the page you
are already on; the text is not inspected, not stored, and never leaves your browser.

In every case, clipboard content is processed **locally in your browser**. As stated in §5, it is
never transmitted to DFKI.

### File access (experimental document review)

By default the extension does not read any file. It reads files only in the two situations
below, both of which you start yourself.

**No new permissions.** Document review uses no browser permission beyond those the extension
already has and adds no websites. The extension has no permission to read files from your disk.
It can only read a file that you yourself hand to the page or to the extension: by choosing it
in a file picker, dragging it in, or pasting it.

**1. Document upload review on supported chat sites — off unless you enable it.** If you switch
on the experimental **Document upload review** setting, then on the supported sites listed in §7,
and only while master protection is on:

- When you attach a file with the page's upload control, drop a file onto the page, or paste a
  copied file, the extension takes the file before the page receives it and reads its name, type,
  size, and — for `.txt`, `.md`, `.csv`, and `.json` files of at most 1 MB — its contents.
- The contents are decoded and, together with the file name, scanned **in your browser's memory**
  by the same local detection used for pasted text, and the items found are shown to you for
  review. If nothing is found, the file is handed to the page unchanged and a notice tells you so.
- When you confirm, the extension builds a copy with the items you approved replaced, in the
  contents and in the file name, and hands that copy to the page: to its upload control, or, on a
  site that accepts files only that way, by pasting it into the chat input field. If you choose
  **Upload original**, the unchanged file is handed over instead. If you cancel, nothing is handed
  to the page. If the scan or the rebuild fails, nothing is handed to the page unless you then
  choose **Upload original**.
- If a replacement in the file would reuse a placeholder that the same chat page already uses for
  a different value, the file is not handed to the page. You can save the sanitized copy instead.
- Other files (for example PDFs, Office documents, images, or larger files) are **not opened**.
  The extension looks only at their name, type, and size, and asks you whether to upload them
  without review. Your answer can be remembered in your settings.
- While this setting is on, the extension looks at every paste on a supported site to see
  whether it carries files, not only pastes into the chat input field. For a paste that does, it
  also reads the pasted text to tell whether that text is merely the files' own names. A paste
  that carries no file is handled exactly as described above under "When you paste". If a paste
  carries both a file and text of its own, the file is held for review and the text is treated
  as any pasted text is: reviewed if it is long enough and aimed at the chat input field, and
  otherwise inserted unchanged.

With the setting off — the default — none of this happens: the extension does not look at files
you attach, drop, or paste, and they reach the page as if the extension were not installed.

**2. Document sanitizer on the options page.** If you open the extension's options page and
give a file to the **Document sanitizer** card, the extension reads that one file in your
browser's memory, scans it locally, shows you the review, and — when you choose to — saves a
sanitized copy through your browser's normal download. In **Restore placeholders in a file**
mode it instead replaces placeholders and synthetic values in the file with the original values
from your identity vault and saves the result as a new file. This happens on the extension's own
page; no website is involved and nothing is uploaded.

**What is and is not kept.** File contents — original or sanitized — and file names are **not
written to extension storage**. They are held in memory for the duration of the action and then
released. What is stored afterwards is the same as after a reviewed paste, under the same
cross-session memory setting (§9): identity vault entries for the values you approved for
replacement, including values found in a file name, the list of placeholders used on that chat
page, and any allowlist or blocklist entry you add from the review. A data file with many
different names or addresses can add many identity vault entries in one step; the review shows
the number beforehand. Document review adds no entry to the local feedback log. A sanitized or
restored copy is written to your disk only if you choose to save it, as an ordinary browser
download outside the extension.

**File-picker notice.** The page script described under "When you copy" also notices when a
supported site opens a kind of file picker that the extension cannot review, and reports that
single fact to the extension so it can show you a warning. The report contains no file name, no
file content, and no reference to any file. Like the clipboard observer, this is part of the page
scripts injected on the supported sites and is present there whether or not document upload
review is on; with it off, nothing in the extension acts on the report.

**How to switch it off.** Document upload review is off by default and is controlled by its own
setting in the popup and on the options page. It also stops whenever master protection is off.
The Document sanitizer does nothing unless you give it a file.

In every case, file contents are processed **locally in your browser**. As stated in §5, they are
never transmitted to DFKI. A file you upload to an AI service after review is sent by you to that
provider (§7).

## 7. AI Services (ChatGPT, Claude, Gemini)

The extension supports use alongside third-party AI chat services, currently:

- ChatGPT (`chatgpt.com`, `chat.openai.com`)
- Claude (`claude.ai`)
- Gemini (`gemini.google.com`)

Transmission of text to one of these providers happens **only when you yourself send** the
reviewed text in that service's chat interface. At that point the text leaves your browser and
is processed by the respective provider under **its own privacy terms and as its own
controller**. The extension does not send anything to these providers on your behalf; it only
helps you review text beforehand.

Files work differently: these services may upload a file as soon as it is attached to the chat
input field, before you send your message. With **Document upload review** switched on, the
extension hands a file to the page only after it has been scanned and, if anything was found,
you have decided what to upload (§6). From then on the page may upload it straight away.

Please consult each provider's privacy policy for how it processes the data you submit.

## 8. Third-Country Transfers

The extension itself causes **no** transfer of personal data to third countries; nothing is
transmitted off your device by the extension. However, if you choose to submit text to an AI
service (see §7), that provider may process your submission in a third country under its own
terms. Any such transfer is governed by the provider, not by DFKI or this extension.

## 9. Local Storage, Retention, and Deletion

The extension stores state in your browser's local extension storage (`chrome.storage.local`),
on your end device only. The following keys may be stored, each only as needed for the function
you use:

| Storage key | Contents | Why it is necessary |
| --- | --- | --- |
| `pg_settings` | Your preferences (categories, sensitivity, replacement mode, theme, Local AI options, allow/block lists, whether document upload review is on and your remembered choice for files it cannot review) | To apply your chosen configuration |
| `pg_conversation_records` | The replacement placeholders used in a conversation, keyed by conversation URL. Placeholders only — no original values | To know which replacements may be restored on a given page |
| `pg_entity_maps` | Placeholder ↔ original-value mappings, keyed by conversation URL, written by versions up to 0.4.2 only. Kept so conversations from before the change still restore; never added to | To restore original values you replaced before this key was retired |
| `pg_identity_vault` | Identity vault entries (stable replacements for recurring identities), including the original values | To produce consistent replacements across pastes, and to restore originals |
| `pg_feedback` | Local correction/feedback records: the corrected item's text, a short excerpt of the text around it, the detected and corrected category, and a timestamp (capped at the last 1000 entries) | To improve your local experience; never uploaded |
| `pg_system_check` | Result of the local system/compatibility check | To show whether Local AI can run on your device |

**Where it is stored:** locally in your browser profile, on your device. It is **not** collected
by DFKI.

**With cross-session memory switched off:** no original values are written to local extension
storage at all. The placeholder ↔ original-value pairs needed to restore what you replaced are
held in `chrome.storage.session` instead, under `pg_conversation_records`. That area is cleared
by the browser when the browser session ends, so restoration survives a page reload and moving
between conversations, and nothing outlives the session.

**Local-storage necessity (§ 25 TDDDG):** the extension uses `chrome.storage.local` only to
provide functions you explicitly request, including applying your settings, keeping
records of which placeholders a conversation used, maintaining stable local replacement
identities and the original values they stand for,
storing local correction records, and showing the local system-compatibility result. This local
storage is necessary for those requested extension functions. It is not used for tracking,
analytics, telemetry, advertising, or remote profiling.

**Files are not stored.** The contents and names of files handled by the experimental document
review or the Document sanitizer (§6) are not written to any of these keys or to any other
extension storage.

**Retention:** data remains until **you** delete it. There is no automatic upload and no
server-side copy. The feedback log is additionally capped at the most recent 1000 entries.

**How to delete it:**

- Clear placeholder mappings per conversation or for all conversations from the extension UI.
- Clear identity vault entries from the Vault card in the options page.
- Clear the local feedback log from the options page.
- Reset settings from the options page.

**On uninstall or browser-profile deletion:** Chrome removes the extension's
`chrome.storage.local` data, so all of the above is deleted by the browser.

## 10. Special Categories of Data (Art. 9 GDPR)

Depending on the text you choose to process, the extension may touch **special categories of
personal data** (Art. 9 GDPR) — for example data revealing health, religion, or similar. Any
such data is **processed locally on your device only** and is **not transmitted to DFKI**. You
decide what text to process and what to send onward to an AI service.

## 11. Automated Decision-Making / Profiling

The extension does **not** carry out automated decision-making that produces legal effects or
similarly significantly affects you within the meaning of Art. 22 GDPR. Detection is **assistive
scoring** that surfaces suggestions for your review; it does not make decisions about a data
subject. If you switch on **auto-mode**, those suggestions are applied to your own pasted text
at your instruction, on your device, and you can undo them; this likewise produces no legal or
similarly significant effect. The extension does not create profiles of users.

## 12. Your Rights

Under the GDPR you have the right to:

- **access** your personal data (Art. 15),
- **rectification** of inaccurate data (Art. 16),
- **erasure** (Art. 17),
- **restriction** of processing (Art. 18),
- **object** to processing (Art. 21),
- **data portability** (Art. 20).

Because data processed by the extension stays on your device and DFKI holds none of it, you can
exercise most of these rights directly by viewing, editing, or deleting your local data (see §9).
For any request concerning DFKI as controller, contact the addresses in §1 and §2.

You also have the right to **lodge a complaint with a supervisory authority** (Art. 77 GDPR), in
particular in the EU member state of your residence, workplace, or the place of the alleged
infringement.

## 13. Diagnostics & Training

User content and local feedback logs are **not used for training** by this project. The local
feedback log (§9) stays on your device and is never uploaded.

The only exception is when **you deliberately create and submit a sanitized sample outside the
extension** (for example, attaching a synthetic example to a report). That is your own,
deliberate action.

Any future diagnostic feature will be **described and assessed separately before it is
introduced**. This policy does not pre-authorize any future diagnostic data flow.

## 14. Public Support / GitHub Issues

Public support is handled via **GitHub Issues, which are public**. Anything you post there is
visible to anyone.

**Do not post** real personal data, confidential documents, real prompts or responses,
screenshots containing real data, secrets, or other sensitive content in GitHub Issues. Keep all
examples **synthetic or sanitized**.

## 15. Confidential Reporting

For sensitive security or privacy reports, contact **pii@dfki.de** directly. Do not use public
GitHub Issues for sensitive reports. See [SECURITY.md](SECURITY.md) for what to include.

## 16. Limits of Detection

Privacy Guardrail is **assistive only**. It does **not guarantee** complete detection, marking,
or removal of personal or sensitive data, and it is **not a compliance product**. Detection can
miss content or mis-flag content. Always review text yourself before sending it to any AI service.

## 17. Impressum

For the full legal notice (provider identification under § 5 DDG), see the
[Impressum](IMPRESSUM.md).
