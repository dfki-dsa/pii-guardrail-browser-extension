import { classifyUploadFile } from '../shared/file-formats/encoding';

/**
 * Who handles a paste.
 *
 * `text` — the paste interceptor, exactly as without the upload guard.
 * `files` — the upload guard. Any `text/plain` is the files' own names and is
 *   discarded; the name is reviewed as part of the file.
 * `both` — the upload guard holds the files and the text goes through the
 *   normal text review. Neither is dropped.
 */
export type PasteOwner = 'text' | 'files' | 'both';

export interface PasteDescription {
  /** `clipboardData.files`, copied out synchronously. */
  files: ReadonlyArray<{ name: string; type?: string }>;
  /** `clipboardData.getData('text/plain')`. */
  text: string;
}

function isImage(file: { name: string; type?: string }): boolean {
  return classifyUploadFile({ name: file.name, type: file.type, size: 0 }).kind === 'image';
}

/**
 * True when the clipboard's text says nothing the files do not: it is empty,
 * or every line is the name or the path of one of the files. A file copied in
 * a file manager can carry its own name as `text/plain`.
 */
export function isNamesOnlyText(text: string, files: ReadonlyArray<{ name: string }>): boolean {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return true;

  const names = new Set(files.map((file) => file.name.toLowerCase()));
  return lines.every((line) => {
    let candidate = line;
    if (/^file:\/\//i.test(candidate)) {
      try {
        candidate = decodeURIComponent(candidate);
      } catch {
        // Not a well-formed URL; compare it as written.
      }
    }
    const base = candidate.split(/[\\/]/).pop() ?? candidate;
    return names.has(base.toLowerCase());
  });
}

/**
 * The paste precedence table of ADR-0003. With the guard off the answer is
 * always `text`, which is today's behaviour.
 *
 * | files            | text/plain  | owner |
 * |------------------|-------------|-------|
 * | none             | anything    | text  |
 * | a non-image file | names only  | files |
 * | a non-image file | other text  | both  |
 * | images only      | other text  | text  |
 * | images only      | names only  | files |
 */
export function decidePasteOwner(paste: PasteDescription, guardActive: boolean): PasteOwner {
  if (!guardActive || paste.files.length === 0) return 'text';

  const namesOnly = isNamesOnlyText(paste.text, paste.files);
  const imagesOnly = paste.files.every(isImage);

  if (imagesOnly) {
    // Cells copied from a spreadsheet carry the text and a bitmap of the
    // selection. The user wants the text; the picture is left alone.
    return namesOnly ? 'files' : 'text';
  }
  return namesOnly ? 'files' : 'both';
}

/** Read what `decidePasteOwner` needs from a paste event. Synchronous. */
export function describePaste(event: ClipboardEvent): PasteDescription & { fileObjects: File[] } {
  const data = event.clipboardData;
  let fileObjects: File[] = [];
  let text = '';
  try {
    fileObjects = data?.files ? Array.from(data.files) : [];
    text = data?.getData('text/plain') ?? '';
  } catch {
    // A clipboard that cannot be read is treated as carrying nothing.
  }
  return { files: fileObjects, fileObjects, text };
}

let reinjecting = false;

/**
 * True while the upload guard is handing files back to the page. Re-injection
 * dispatches the same event types the interceptors listen for, and
 * `dispatchEvent` is synchronous, so a flag set around the dispatch is exact:
 * both interceptors return at once while it is set.
 */
export function isReinjecting(): boolean {
  return reinjecting;
}

export function whileReinjecting<T>(dispatch: () => T): T {
  const previous = reinjecting;
  reinjecting = true;
  try {
    return dispatch();
  } finally {
    reinjecting = previous;
  }
}
