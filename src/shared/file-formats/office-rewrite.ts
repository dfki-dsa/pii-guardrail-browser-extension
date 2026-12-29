/**
 * Privacy Guardrail — in-place `.docx` and `.xlsx` rewriter (ADR-0003, Phase 2b)
 *
 * Rewrites an Office package in place ONLY when every ZIP entry and XML feature
 * is on a strict allowlist so no uninspected part (media, pivot caches, hidden
 * sheets/rows/columns, tracked changes, external links, custom XML) can leak
 * personal data. Document metadata (`docProps/core.xml`, `docProps/app.xml`) is
 * always stripped. Any package outside the allowlist returns `'fallback-text'`
 * so the pipeline seamlessly falls back to Phase 2a converted-text export.
 */

import { MAX_FILE_GUARD_BYTES, type OfficeFormat } from './encoding';
import { refusesOfficeParts } from './docx-extract';
import type { Segment, SegmentReplacement } from './types';
import { encodeXmlText, forEachXmlToken } from './xml-text';
import { readZipEntries, type ZipFailureReason } from './zip-reader';
import { writeZipEntries } from './zip-writer';

function rewriteZipFailure(reason: ZipFailureReason): OfficeRewritePrepareResult {
  return { ok: false, reason: reason === 'invalid' ? 'invalid-office' : reason };
}

export interface OfficeRewritePlan {
  sourceFormat: OfficeFormat;
  /** Segments in document order for scanning and review. */
  segments: Segment[];
  /** Rebuild the `.docx` / `.xlsx` ZIP bytes with `replacements` applied and metadata stripped. */
  rebuild(replacements: readonly SegmentReplacement[]): Uint8Array;
}

export type OfficeRewritePrepareResult =
  | { ok: true; plan: OfficeRewritePlan }
  | { ok: false; reason: 'fallback-text' | 'encrypted' | 'invalid-office' | 'empty-office' | 'oversized' };

interface TextSplice {
  start: number;
  end: number;
  replacement: string;
}

interface TextRunSpan {
  openStart: number;
  openEnd: number;
  closeStart: number;
  closeEnd: number;
  text: string;
}

type RewriteBinding =
  | { kind: 'runs'; part: string; tagName: string; runs: TextRunSpan[] }
  | { kind: 'xlsx-num-cell'; part: string; cellStart: number; cellEnd: number; keptAttrs: string }
  | { kind: 'xlsx-sheet-name'; part: string; tagStart: number; tagEnd: number; rawTag: string };

const EMPTY_CORE_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"/>';
const EMPTY_APP_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"/>';

const METADATA_PARTS: Readonly<Record<string, string>> = {
  'docProps/core.xml': EMPTY_CORE_XML,
  'docProps/app.xml': EMPTY_APP_XML,
};

const DOCX_TEXT_PART = /^word\/(document|footnotes|endnotes|header\d*|footer\d*)\.xml$/;
const DOCX_ALLOWED_STATIC =
  /^(\[Content_Types\]\.xml|_rels\/\.rels|word\/_rels\/(document|footnotes|endnotes|header\d*|footer\d*)\.xml\.rels|word\/(styles|stylesWithEffects|numbering|settings|webSettings|fontTable)\.xml|word\/theme\/theme\d*\.xml)$/;
const DOCX_UNSAFE_TAGS = new Set([
  'w:del',
  'w:delText',
  'w:ins',
  'w:vanish',
  'w:specVanish',
  'w:instrText',
  'w:fldSimple',
  'mc:AlternateContent',
  'w:txbxContent',
  'a:t',
  'w:commentReference',
  'w:hyperlink',
]);
const SEPARATOR_NOTE = /^(continuation)?[sS]eparator$/;

const XLSX_SHEET_PART = /^xl\/worksheets\/sheet\d+\.xml$/;
const XLSX_ALLOWED_STATIC =
  /^(\[Content_Types\]\.xml|_rels\/\.rels|xl\/workbook\.xml|xl\/_rels\/workbook\.xml\.rels|xl\/styles\.xml|xl\/theme\/theme\d*\.xml|xl\/sharedStrings\.xml)$/;
const XLSX_UNSAFE_WORKBOOK_TAGS = new Set(['definedName', 'externalReference']);
const XLSX_UNSAFE_SHEET_TAGS = new Set(['f', 'rPh', 'headerFooter', 'dataValidations', 'hyperlinks']);
const XLSX_ESCAPE = /_x([0-9a-fA-F]{4})_/g;

function localName(name: string): string {
  return name.slice(name.indexOf(':') + 1);
}

function isXmlTrue(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

function decodeXlsxEscapes(text: string): string {
  if (!text.includes('_x')) return text;
  return text.replace(XLSX_ESCAPE, (match, hex: string) => {
    const code = parseInt(hex, 16);
    return code > 0 && (code < 0xd800 || code > 0xdfff) ? String.fromCharCode(code) : match;
  });
}

function hasExternalRelationship(xml: string): boolean {
  let external = false;
  forEachXmlToken(xml, (token) => {
    if (external) return;
    if ((token.kind === 'open' || token.kind === 'self') && localName(token.name) === 'Relationship') {
      if (token.attrs.TargetMode?.toLowerCase() === 'external') external = true;
    }
  });
  return external;
}

function applySplices(source: string, splices: TextSplice[]): string {
  if (splices.length === 0) return source;
  const sorted = [...splices].sort((a, b) => b.start - a.start);
  let out = source;
  for (const splice of sorted) {
    out = out.slice(0, splice.start) + splice.replacement + out.slice(splice.end);
  }
  return out;
}

const MAX_XLSX_SHEET_NAME = 31;

/** Sanitize a replacement worksheet tab name for Excel's strict naming rules. */
function sanitizeSheetName(name: string, usedLower: Set<string>): string {
  const cleaned = name
    .replace(/[[\]]/g, '')
    .replace(/[:\\/?*]/g, '_')
    .replace(/^'+|'+$/g, '')
    .trim();
  const base = (cleaned || 'Sheet').slice(0, MAX_XLSX_SHEET_NAME);
  if (!usedLower.has(base.toLowerCase())) {
    usedLower.add(base.toLowerCase());
    return base;
  }
  for (let n = 2; ; n++) {
    const suffix = ` (${n})`;
    const candidate = `${base.slice(0, MAX_XLSX_SHEET_NAME - suffix.length)}${suffix}`;
    if (!usedLower.has(candidate.toLowerCase())) {
      usedLower.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

/**
 * Distribute span replacements across individual XML runs so untouched runs
 * keep their original XML and formatting (bold, italic, color, font).
 */
function rewriteRunsWithInsertions(
  runs: readonly TextRunSpan[],
  replacement: SegmentReplacement,
  expectedLength: number,
): string[] | null {
  const insertions = replacement.insertions;
  if (!insertions || insertions.length === 0) return null;
  if (insertions.some((ins) => typeof ins.sourceEnd !== 'number')) return null;
  // If `_xHHHH_` decoding changed run length vs segment value, fall back to whole-value splice.
  if (runs.reduce((sum, run) => sum + run.text.length, 0) !== expectedLength) return null;

  const sorted = [...insertions].sort((a, b) => a.sourceStart - b.sourceStart);
  const out: string[] = [];
  let offset = 0;

  for (const run of runs) {
    const runStart = offset;
    const runEnd = offset + run.text.length;
    offset = runEnd;

    let piece = '';
    let cursor = runStart;
    for (const ins of sorted) {
      const srcStart = ins.sourceStart;
      const srcEnd = ins.sourceEnd!;
      if (srcEnd <= runStart) continue;
      if (srcStart >= runEnd) break;

      if (srcStart > cursor) {
        piece += run.text.slice(cursor - runStart, srcStart - runStart);
      }
      // Emit the replacement text in the run where the replaced span starts.
      if (srcStart >= runStart && srcStart < runEnd) {
        piece += ins.replacement;
      }
      cursor = Math.max(cursor, Math.min(runEnd, srcEnd));
    }
    if (cursor < runEnd) {
      piece += run.text.slice(cursor - runStart);
    }
    out.push(piece);
  }
  return out;
}

function buildRebuilder(
  sourceFormat: OfficeFormat,
  entryNames: readonly string[],
  rawEntries: Map<string, Uint8Array>,
  xmlParts: Map<string, string>,
  bindings: readonly RewriteBinding[],
  segments: Segment[],
): OfficeRewritePlan {
  const encoder = new TextEncoder();

  const rebuild = (replacements: readonly SegmentReplacement[]): Uint8Array => {
    const splicesByPart = new Map<string, TextSplice[]>();
    const addSplice = (part: string, splice: TextSplice): void => {
      const list = splicesByPart.get(part);
      if (list) list.push(splice);
      else splicesByPart.set(part, [splice]);
    };

    const replacedSheetIndices = new Set(
      replacements
        .filter((r) => bindings[r.segmentIndex]?.kind === 'xlsx-sheet-name')
        .map((r) => r.segmentIndex),
    );
    const usedSheetNames = new Set<string>();
    for (let i = 0; i < bindings.length; i++) {
      if (bindings[i]?.kind === 'xlsx-sheet-name' && !replacedSheetIndices.has(i)) {
        usedSheetNames.add(segments[i].value.toLowerCase());
      }
    }

    for (const replacement of replacements) {
      const binding = bindings[replacement.segmentIndex];
      if (!binding) continue;
      if (binding.kind === 'runs') {
        const distributed = rewriteRunsWithInsertions(
          binding.runs,
          replacement,
          segments[replacement.segmentIndex]?.value.length ?? -1,
        );
        if (distributed) {
          for (let i = 0; i < binding.runs.length; i++) {
            const run = binding.runs[i];
            const nextText = distributed[i];
            if (nextText === run.text) continue;
            if (nextText === '') {
              addSplice(binding.part, { start: run.openEnd, end: run.closeStart, replacement: '' });
            } else {
              addSplice(binding.part, {
                start: run.openStart,
                end: run.closeEnd,
                replacement: `<${binding.tagName} xml:space="preserve">${encodeXmlText(nextText)}</${binding.tagName}>`,
              });
            }
          }
        } else {
          const [first, ...rest] = binding.runs;
          if (!first) continue;
          addSplice(binding.part, {
            start: first.openStart,
            end: first.closeEnd,
            replacement: `<${binding.tagName} xml:space="preserve">${encodeXmlText(replacement.value)}</${binding.tagName}>`,
          });
          for (const extra of rest) {
            addSplice(binding.part, { start: extra.openEnd, end: extra.closeStart, replacement: '' });
          }
        }
      } else if (binding.kind === 'xlsx-sheet-name') {
        const safeName = sanitizeSheetName(replacement.value, usedSheetNames);
        const updatedTag = binding.rawTag.replace(
          /(\bname\s*=\s*)(?:"[^"]*"|'[^']*')/,
          (_match, prefix: string) => `${prefix}"${escapeXmlAttr(safeName)}"`,
        );
        addSplice(binding.part, { start: binding.tagStart, end: binding.tagEnd, replacement: updatedTag });
      } else {
        const attrs = binding.keptAttrs ? `${binding.keptAttrs} ` : '';
        addSplice(binding.part, {
          start: binding.cellStart,
          end: binding.cellEnd,
          replacement: `<c ${attrs}t="inlineStr"><is><t xml:space="preserve">${encodeXmlText(replacement.value)}</t></is></c>`,
        });
      }
    }

    const outEntries = entryNames.map((name) => {
      const stripped = METADATA_PARTS[name];
      if (stripped !== undefined) {
        return { name, data: encoder.encode(stripped) };
      }
      const splices = splicesByPart.get(name);
      if (splices && splices.length > 0) {
        const xml = xmlParts.get(name) ?? '';
        return { name, data: encoder.encode(applySplices(xml, splices)) };
      }
      return { name, data: rawEntries.get(name) ?? new Uint8Array(0) };
    });

    return writeZipEntries(outEntries);
  };

  return { sourceFormat, segments, rebuild };
}

/**
 * Inspect a `.docx` package for safe in-place rewriting. Returns `'fallback-text'`
 * when the package contains any non-allowlisted part or unsupported XML construct.
 */
export async function prepareDocxRewrite(bytes: Uint8Array): Promise<OfficeRewritePrepareResult> {
  const zip = await readZipEntries(bytes, () => true);
  if (!zip.ok) return rewriteZipFailure(zip.reason);
  if (refusesOfficeParts(zip.entryNames, 'word/vbaproject.bin') || !zip.entries.has('word/document.xml')) {
    return { ok: false, reason: 'invalid-office' };
  }

  for (const name of zip.entryNames) {
    if (name in METADATA_PARTS || DOCX_TEXT_PART.test(name) || DOCX_ALLOWED_STATIC.test(name)) continue;
    return { ok: false, reason: 'fallback-text' };
  }

  const decoder = new TextDecoder();
  const xmlParts = new Map<string, string>();
  for (const name of zip.entryNames) {
    if (name.endsWith('.rels')) {
      const xml = decoder.decode(zip.entries.get(name)!);
      if (hasExternalRelationship(xml)) return { ok: false, reason: 'fallback-text' };
    }
  }

  const textPartNames = zip.entryNames.filter((name) => DOCX_TEXT_PART.test(name));
  const segments: Segment[] = [];
  const bindings: RewriteBinding[] = [];
  let totalChars = 0;
  let record = 0;

  for (const partName of textPartNames) {
    const xml = decoder.decode(zip.entries.get(partName)!);
    xmlParts.set(partName, xml);

    let unsafe = false;
    let separatorNote = false;
    let currentRuns: TextRunSpan[] = [];
    let openT: { openStart: number; openEnd: number; text: string } | null = null;

    const flushRuns = (): void => {
      if (currentRuns.length === 0) return;
      const value = currentRuns.map((run) => run.text).join('');
      const runs = currentRuns;
      currentRuns = [];
      if (value.trim() === '') return;
      totalChars += value.length;
      segments.push({
        index: segments.length,
        record: record++,
        role: 'value',
        valueKind: 'text',
        value,
        start: runs[0].openStart,
        end: runs[runs.length - 1].closeEnd,
      });
      bindings.push({ kind: 'runs', part: partName, tagName: 'w:t', runs });
    };

    forEachXmlToken(xml, (token) => {
      if (unsafe || totalChars > MAX_FILE_GUARD_BYTES) return;
      if (token.kind === 'text') {
        if (openT && !separatorNote) openT.text += token.text;
        return;
      }
      if (DOCX_UNSAFE_TAGS.has(token.name)) {
        unsafe = true;
        return;
      }
      switch (token.name) {
        case 'w:footnote':
        case 'w:endnote':
          separatorNote = token.kind === 'open' && SEPARATOR_NOTE.test(token.attrs['w:type'] ?? '');
          return;
        case 'w:p':
          flushRuns();
          return;
        case 'w:tab':
        case 'w:br':
        case 'w:cr':
          flushRuns();
          return;
        case 'w:t':
          if (token.kind === 'open') {
            openT = { openStart: token.start, openEnd: token.end, text: '' };
          } else if (token.kind === 'close' && openT) {
            if (!separatorNote) {
              currentRuns.push({
                openStart: openT.openStart,
                openEnd: openT.openEnd,
                closeStart: token.start,
                closeEnd: token.end,
                text: openT.text,
              });
            }
            openT = null;
          }
          return;
        default:
          return;
      }
    });
    flushRuns();

    if (unsafe) return { ok: false, reason: 'fallback-text' };
    if (totalChars > MAX_FILE_GUARD_BYTES) return { ok: false, reason: 'oversized' };
  }

  if (segments.length === 0) return { ok: false, reason: 'empty-office' };
  return {
    ok: true,
    plan: buildRebuilder('docx', zip.entryNames, zip.entries, xmlParts, bindings, segments),
  };
}

function escapeXmlAttr(value: string): string {
  return encodeXmlText(value).replace(/"/g, '&quot;');
}

/**
 * Inspect an `.xlsx` package for safe in-place rewriting. Returns `'fallback-text'`
 * when the workbook contains formulas, hidden sheets/rows/columns, pivot caches,
 * comments, drawings, defined names, or any non-allowlisted part.
 */
export async function prepareXlsxRewrite(bytes: Uint8Array): Promise<OfficeRewritePrepareResult> {
  const zip = await readZipEntries(bytes, () => true);
  if (!zip.ok) return rewriteZipFailure(zip.reason);
  if (refusesOfficeParts(zip.entryNames, 'xl/vbaproject.bin') || !zip.entries.has('xl/workbook.xml')) {
    return { ok: false, reason: 'invalid-office' };
  }

  for (const name of zip.entryNames) {
    if (name in METADATA_PARTS || XLSX_SHEET_PART.test(name) || XLSX_ALLOWED_STATIC.test(name)) continue;
    return { ok: false, reason: 'fallback-text' };
  }

  const decoder = new TextDecoder();
  for (const name of zip.entryNames) {
    if (name.endsWith('.rels')) {
      const xml = decoder.decode(zip.entries.get(name)!);
      if (hasExternalRelationship(xml)) return { ok: false, reason: 'fallback-text' };
    }
  }

  // Check workbook for hidden sheets, defined names, or external references,
  // and collect visible worksheet tab names so they are reviewed too.
  const workbookXml = decoder.decode(zip.entries.get('xl/workbook.xml')!);
  const xmlParts = new Map<string, string>([['xl/workbook.xml', workbookXml]]);
  const segments: Segment[] = [];
  const bindings: RewriteBinding[] = [];
  let totalChars = 0;
  let record = 0;
  let unsafeWorkbook = false;
  forEachXmlToken(workbookXml, (token) => {
    if (unsafeWorkbook || token.kind === 'text') return;
    const name = localName(token.name);
    if (XLSX_UNSAFE_WORKBOOK_TAGS.has(name)) {
      unsafeWorkbook = true;
      return;
    }
    if ((token.kind === 'open' || token.kind === 'self') && name === 'sheet') {
      if (token.attrs.state === 'hidden' || token.attrs.state === 'veryHidden') {
        unsafeWorkbook = true;
        return;
      }
      const tabName = decodeXlsxEscapes(token.attrs.name ?? '');
      if (tabName.trim() !== '') {
        totalChars += tabName.length;
        segments.push({
          index: segments.length,
          record: record++,
          role: 'value',
          valueKind: 'string',
          value: tabName,
          start: token.start,
          end: token.end,
        });
        bindings.push({
          kind: 'xlsx-sheet-name',
          part: 'xl/workbook.xml',
          tagStart: token.start,
          tagEnd: token.end,
          rawTag: workbookXml.slice(token.start, token.end),
        });
      }
    }
  });
  if (unsafeWorkbook) return { ok: false, reason: 'fallback-text' };

  // 1. Shared strings table (`xl/sharedStrings.xml`).
  if (zip.entries.has('xl/sharedStrings.xml')) {
    const ssXml = decoder.decode(zip.entries.get('xl/sharedStrings.xml')!);
    xmlParts.set('xl/sharedStrings.xml', ssXml);
    let unsafe = false;
    let inSi = false;
    let runs: TextRunSpan[] = [];
    let openT: { openStart: number; openEnd: number; text: string } | null = null;

    forEachXmlToken(ssXml, (token) => {
      if (unsafe || totalChars > MAX_FILE_GUARD_BYTES) return;
      if (token.kind === 'text') {
        if (openT) openT.text += token.text;
        return;
      }
      const name = localName(token.name);
      if (name === 'rPh') {
        unsafe = true;
        return;
      }
      if (name === 'si') {
        if (token.kind === 'open') {
          inSi = true;
          runs = [];
        } else if (token.kind === 'close') {
          if (runs.length > 0) {
            const value = decodeXlsxEscapes(runs.map((r) => r.text).join(''));
            if (value.trim() !== '') {
              totalChars += value.length;
              segments.push({
                index: segments.length,
                record: record++,
                role: 'value',
                valueKind: 'string',
                value,
                start: runs[0].openStart,
                end: runs[runs.length - 1].closeEnd,
              });
              bindings.push({ kind: 'runs', part: 'xl/sharedStrings.xml', tagName: 't', runs });
            }
          }
          inSi = false;
          runs = [];
          openT = null;
        }
      } else if (inSi && name === 't') {
        if (token.kind === 'open') {
          openT = { openStart: token.start, openEnd: token.end, text: '' };
        } else if (token.kind === 'close' && openT) {
          runs.push({
            openStart: openT.openStart,
            openEnd: openT.openEnd,
            closeStart: token.start,
            closeEnd: token.end,
            text: openT.text,
          });
          openT = null;
        }
      }
    });

    if (unsafe) return { ok: false, reason: 'fallback-text' };
    if (totalChars > MAX_FILE_GUARD_BYTES) return { ok: false, reason: 'oversized' };
  }

  // 2. Worksheet inline strings and plain numeric/string cells.
  const sheetNames = zip.entryNames.filter((name) => XLSX_SHEET_PART.test(name));
  for (const sheetName of sheetNames) {
    const sheetXml = decoder.decode(zip.entries.get(sheetName)!);
    xmlParts.set(sheetName, sheetXml);

    let unsafe = false;
    let openCell: { start: number; type: string; keptAttrs: string } | null = null;
    let inlineRuns: TextRunSpan[] = [];
    let openT: { openStart: number; openEnd: number; text: string } | null = null;
    let inV = false;
    let vText = '';

    forEachXmlToken(sheetXml, (token) => {
      if (unsafe || totalChars > MAX_FILE_GUARD_BYTES) return;
      if (token.kind === 'text') {
        if (openT) openT.text += token.text;
        else if (inV) vText += token.text;
        return;
      }
      const name = localName(token.name);
      if (XLSX_UNSAFE_SHEET_TAGS.has(name) && (name === 'f' || token.kind === 'open')) {
        unsafe = true;
        return;
      }
      if ((name === 'row' || name === 'col') && token.kind !== 'close' && isXmlTrue(token.attrs.hidden)) {
        unsafe = true;
        return;
      }
      if (name === 'c') {
        if (token.kind === 'open') {
          const type = token.attrs.t ?? '';
          const kept = Object.entries(token.attrs)
            .filter(([k]) => k !== 't')
            .map(([k, v]) => `${k}="${escapeXmlAttr(v)}"`)
            .join(' ');
          openCell = { start: token.start, type, keptAttrs: kept };
          inlineRuns = [];
          openT = null;
          inV = false;
          vText = '';
        } else if (token.kind === 'close' && openCell) {
          if (openCell.type === 'inlineStr' && inlineRuns.length > 0) {
            const value = decodeXlsxEscapes(inlineRuns.map((r) => r.text).join(''));
            if (value.trim() !== '') {
              totalChars += value.length;
              segments.push({
                index: segments.length,
                record: record++,
                role: 'value',
                valueKind: 'string',
                value,
                start: inlineRuns[0].openStart,
                end: inlineRuns[inlineRuns.length - 1].closeEnd,
              });
              bindings.push({ kind: 'runs', part: sheetName, tagName: 't', runs: inlineRuns });
            }
          } else if ((openCell.type === '' || openCell.type === 'n') && vText.trim() !== '') {
            totalChars += vText.length;
            segments.push({
              index: segments.length,
              record: record++,
              role: 'value',
              valueKind: 'string',
              value: vText,
              start: openCell.start,
              end: token.end,
            });
            bindings.push({
              kind: 'xlsx-num-cell',
              part: sheetName,
              cellStart: openCell.start,
              cellEnd: token.end,
              keptAttrs: openCell.keptAttrs,
            });
          }
          openCell = null;
          inlineRuns = [];
          openT = null;
          inV = false;
          vText = '';
        }
      } else if (openCell?.type === 'inlineStr' && name === 't') {
        if (token.kind === 'open') {
          openT = { openStart: token.start, openEnd: token.end, text: '' };
        } else if (token.kind === 'close' && openT) {
          inlineRuns.push({
            openStart: openT.openStart,
            openEnd: openT.openEnd,
            closeStart: token.start,
            closeEnd: token.end,
            text: openT.text,
          });
          openT = null;
        }
      } else if (openCell && name === 'v') {
        inV = token.kind === 'open';
      }
    });

    if (unsafe) return { ok: false, reason: 'fallback-text' };
    if (totalChars > MAX_FILE_GUARD_BYTES) return { ok: false, reason: 'oversized' };
  }

  if (segments.length === 0) return { ok: false, reason: 'empty-office' };
  return {
    ok: true,
    plan: buildRebuilder('xlsx', zip.entryNames, zip.entries, xmlParts, bindings, segments),
  };
}
