/**
 * Privacy Guardrail — a small XML scanner for Office parts
 *
 * One forward pass over the markup, reporting tags and text as it goes. No
 * DOM, no DTD, no entity expansion beyond the five XML names and numeric
 * references, so a crafted part cannot make it fetch, recurse or blow up.
 */

export type XmlToken =
  | { kind: 'open'; name: string; attrs: Record<string, string>; start: number; end: number }
  | { kind: 'self'; name: string; attrs: Record<string, string>; start: number; end: number }
  | { kind: 'close'; name: string; start: number; end: number }
  | { kind: 'text'; text: string; start: number; end: number };

const ENTITY = /&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([0-9a-fA-F]+));/g;
const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const ATTRIBUTE = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
// XML 1.0 forbids C0 control chars except TAB (0x09), LF (0x0A), CR (0x0D).
const ILLEGAL_XML_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;

/** Escape text for placement inside an XML element body. */
export function encodeXmlText(text: string): string {
  return text
    .replace(ILLEGAL_XML_CHARS, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Decode the predefined entities and numeric references; anything else stays as written. */
export function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(ENTITY, (match, named: string | undefined, dec: string | undefined, hex: string | undefined) => {
    if (named) return NAMED_ENTITIES[named];
    const code = parseInt(dec ?? hex ?? '', dec ? 10 : 16);
    const valid = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
    return valid ? String.fromCodePoint(code) : match;
  });
}

/** `name="value"` and `name='value'` pairs, values decoded. */
export function parseXmlAttrs(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of rawAttrs.matchAll(ATTRIBUTE)) attrs[match[1]] = decodeXmlEntities(match[2] ?? match[3] ?? '');
  return attrs;
}

/** The index of the `>` that closes the tag opened at `from`, honouring quotes. */
function findTagEnd(xml: string, from: number): number {
  let quote = '';
  for (let i = from; i < xml.length; i++) {
    const char = xml[i];
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '>') {
      return i;
    }
  }
  return -1;
}

/** Skip past the first occurrence of `closer` after `from`, or to the end. */
function skipPast(xml: string, from: number, closer: string): number {
  const end = xml.indexOf(closer, from);
  return end === -1 ? xml.length : end + closer.length;
}

export function forEachXmlToken(xml: string, onToken: (token: XmlToken) => void): void {
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) {
      onToken({ kind: 'text', text: decodeXmlEntities(xml.slice(i)), start: i, end: xml.length });
      break;
    }
    if (lt > i) onToken({ kind: 'text', text: decodeXmlEntities(xml.slice(i, lt)), start: i, end: lt });

    if (xml.startsWith('<!--', lt)) {
      i = skipPast(xml, lt + 4, '-->');
    } else if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      const next = end === -1 ? xml.length : end + 3;
      onToken({ kind: 'text', text: xml.slice(lt + 9, end === -1 ? xml.length : end), start: lt, end: next });
      i = next;
    } else if (xml.startsWith('<?', lt)) {
      i = skipPast(xml, lt + 2, '?>');
    } else if (xml.startsWith('<!', lt)) {
      // A DOCTYPE, with or without an internal subset. Nothing in it is used.
      const gt = xml.indexOf('>', lt);
      const subset = xml.indexOf('[', lt);
      i = subset !== -1 && (gt === -1 || subset < gt) ? skipPast(xml, subset, ']>') : skipPast(xml, lt, '>');
    } else {
      const gt = findTagEnd(xml, lt + 1);
      if (gt === -1) break;
      const inner = xml.slice(lt + 1, gt).trim();
      const end = gt + 1;
      i = end;
      if (inner.startsWith('/')) {
        onToken({ kind: 'close', name: inner.slice(1).trim(), start: lt, end });
        continue;
      }
      const self = inner.endsWith('/');
      const body = self ? inner.slice(0, -1) : inner;
      const space = body.search(/\s/);
      const name = space === -1 ? body : body.slice(0, space);
      const attrs = space === -1 ? {} : parseXmlAttrs(body.slice(space));
      onToken({ kind: self ? 'self' : 'open', name, attrs, start: lt, end });
    }
  }
}
