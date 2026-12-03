import { emptyVaultData } from '../../../src/shared/identity-vault';
import {
  findMarkdownCodeRanges,
  parseDocument,
  rebuildDocument,
  rebuildMd,
  sanitizeDocument,
  verifyEquivalence,
  type ParsedDocument,
  type SegmentReplacement,
} from '../../../src/shared/file-formats';
import { spanIn } from './helpers';

// markdown-it is the CommonMark renderer the project already ships for its
// terms page. It is the judge of what a rewritten `.md` renders as.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const MarkdownIt = require('markdown-it');
const markdown = new MarkdownIt();

function render(source: string): string {
  return markdown.render(source) as string;
}

/** Replace each needle with a placeholder through the real replacement path. */
function redact(format: 'txt' | 'md', source: string, needles: string[]): string {
  const doc = parseDocument(format, source);
  const spans = needles.map((needle) => spanIn(doc.segments, 0, needle, 'PERSON'));
  const result = sanitizeDocument(doc, doc.segments, spans);
  if (!result.ok) throw new Error(result.reason);
  return result.text;
}

const AWKWARD_TEXT = [
  '',
  'one line, no newline',
  'unix\nlines\n',
  'windows\r\nlines\r\n',
  'old mac\rlines\r',
  'mixed\r\nendings\nin\rone file',
  '\n\n\nleading blank lines',
  'trailing spaces   \n\ttabs\t\n',
  'Zoë Müller 日本 😀\n',
  '﻿a second BOM is content',
];

describe('.txt codec', () => {
  test.each(AWKWARD_TEXT)('rebuilds %j unchanged when nothing is replaced', (source) => {
    const doc = parseDocument('txt', source);

    expect(rebuildDocument(doc, []).text).toBe(source);
    expect(verifyEquivalence(doc, source)).toEqual({ ok: true });
  });

  test('is one segment holding the whole text', () => {
    const source = 'first line\r\nsecond line\n';
    const doc = parseDocument('txt', source);

    expect(doc.fallbackPlainText).toBe(false);
    expect(doc.segments).toHaveLength(1);
    expect(doc.segments[0]).toEqual(
      expect.objectContaining({ start: 0, end: source.length, value: source, role: 'value', valueKind: 'text' }),
    );
  });

  test('an empty file has nothing to scan', () => {
    expect(parseDocument('txt', '').segments).toEqual([]);
  });

  test('keeps line endings around a replacement', () => {
    expect(redact('txt', 'Dear Jane Doe,\r\n\r\nRegards\r\n', ['Jane Doe'])).toBe(
      'Dear [PERSON_1],\r\n\r\nRegards\r\n',
    );
  });

  test('does not escape anything: plain text has no link syntax', () => {
    expect(redact('txt', 'Met Jane Doe(PM) yesterday', ['Jane Doe'])).toBe('Met [PERSON_1](PM) yesterday');
  });
});

describe('.md codec', () => {
  test.each([...AWKWARD_TEXT, '# Title\n\n- [link](https://example.com)\n\n```js\nconst a = 1;\n```\n'])(
    'rebuilds %j unchanged when nothing is replaced',
    (source) => {
      const doc = parseDocument('md', source);

      expect(rebuildDocument(doc, []).text).toBe(source);
    },
  );

  describe('a placeholder must not become a link', () => {
    test('followed by "(": the parenthesis is escaped and renders literally', () => {
      const source = 'Met Jane Doe(PM) yesterday';
      const output = redact('md', source, ['Jane Doe']);

      expect(output).toBe('Met [PERSON_1]\\(PM) yesterday');
      expect(render(output)).toBe('<p>Met [PERSON_1](PM) yesterday</p>\n');
      // What the unescaped form would have done: a link, and "(PM)" gone.
      const naive = render('Met [PERSON_1](PM) yesterday');
      expect(naive).toContain('<a href="PM">PERSON_1</a>');
      expect(naive).not.toContain('(PM)');
    });

    test('followed by "[": no reference link forms', () => {
      const source = '[x]: https://example.com\n\nSee Jane Doe[x] for details';
      const output = redact('md', source, ['Jane Doe']);

      expect(output).toBe('[x]: https://example.com\n\nSee [PERSON_1]\\[x] for details');
      const html = render(output);
      expect(html).toContain('See [PERSON_1][x] for details');
      expect(html).not.toContain('<a ');
      // Unescaped, the placeholder becomes the text of a link to the definition.
      expect(render('[x]: https://example.com\n\nSee [PERSON_1][x] for details')).toContain(
        '<a href="https://example.com">PERSON_1</a>',
      );
    });

    test('at the start of a line and followed by ":": no link definition forms', () => {
      const source = 'Contacts\n\nJane Doe: https://example.com/jane\n';
      const output = redact('md', source, ['Jane Doe']);

      expect(output).toBe('Contacts\n\n[PERSON_1]\\: https://example.com/jane\n');
      expect(render(output)).toContain('[PERSON_1]: https://example.com/jane');
      // Unescaped, the whole line is a definition and renders as nothing.
      expect(render('Contacts\n\n[PERSON_1]: https://example.com/jane\n')).toBe('<p>Contacts</p>\n');
    });

    test('at the start of a quoted or list line, ":" is escaped too', () => {
      expect(redact('md', '> Jane Doe: /jane\n', ['Jane Doe'])).toBe('> [PERSON_1]\\: /jane\n');
      expect(redact('md', '- Jane Doe: /jane\n', ['Jane Doe'])).toBe('- [PERSON_1]\\: /jane\n');
      expect(redact('md', 'intro\r\n   Jane Doe: /jane\r\n', ['Jane Doe'])).toBe(
        'intro\r\n   [PERSON_1]\\: /jane\r\n',
      );
    });

    test('the token itself is never altered', () => {
      const output = redact('md', 'Jane Doe(PM), Jane Doe[1] and\nJane Doe: x', [
        'Jane Doe',
      ]);

      expect(output.startsWith('[PERSON_1]\\(PM)')).toBe(true);
      expect(output).not.toContain('\\[PERSON_1');
      expect(output).not.toContain('PERSON_1\\]');
    });
  });

  describe('no escape is added', () => {
    test('when the next character forms no link', () => {
      expect(redact('md', 'Jane Doe wrote. Jane Doe, again; Jane Doe!', ['Jane Doe'])).toBe(
        '[PERSON_1] wrote. Jane Doe, again; Jane Doe!',
      );
      const doc = parseDocument('md', 'Ask Jane Doe: she knows.');
      const result = sanitizeDocument(doc, doc.segments, [spanIn(doc.segments, 0, 'Jane Doe', 'PERSON')]);
      // Mid-line, a colon after the placeholder is just a colon.
      expect(result.ok && result.text).toBe('Ask [PERSON_1]: she knows.');
    });

    test('inside inline code', () => {
      const output = redact('md', 'Call `Jane Doe(PM)` to check.', ['Jane Doe']);

      expect(output).toBe('Call `[PERSON_1](PM)` to check.');
      expect(render(output)).toBe('<p>Call <code>[PERSON_1](PM)</code> to check.</p>\n');
    });

    test('inside a fenced code block', () => {
      const source = 'Example:\n\n```\nJane Doe(PM)\nJane Doe: x\n```\n';
      const doc = parseDocument('md', source);
      const first = spanIn(doc.segments, 0, 'Jane Doe', 'PERSON');
      const second = spanIn(doc.segments, 0, 'Jane Doe', 'PERSON', { from: first.endChar });
      const result = sanitizeDocument(doc, doc.segments, [first, second]);

      expect(result.ok && result.text).toBe('Example:\n\n```\n[PERSON_1](PM)\n[PERSON_1]: x\n```\n');
    });

    test('inside an HTML code element', () => {
      expect(redact('md', '<code>Jane Doe(PM)</code>', ['Jane Doe'])).toBe('<code>[PERSON_1](PM)</code>');
    });

    test('for a synthetic value, which has no brackets', () => {
      const source = 'Met Jane Doe(PM) yesterday';
      const doc = parseDocument('md', source);
      const vault = emptyVaultData();
      const result = sanitizeDocument(doc, doc.segments, [spanIn(doc.segments, 0, 'Jane Doe', 'PERSON')], {
        vault: { data: vault, defaultMode: 'synthetic' },
      });

      const synthetic = vault.records[0].syntheticValue;
      expect(synthetic).not.toBe('');
      expect(result.ok && result.text).toBe(`Met ${synthetic}(PM) yesterday`);
    });

    test('for a name already inside link text, which stays a link', () => {
      const source = 'See [Jane Doe](https://example.com/jane) for details';
      const output = redact('md', source, ['Jane Doe']);

      expect(output).toBe('See [[PERSON_1]](https://example.com/jane) for details');
      expect(render(output)).toBe(
        '<p>See <a href="https://example.com/jane">[PERSON_1]</a> for details</p>\n',
      );
    });

    test('for a name inside a link target: the link breaks, which is intended', () => {
      const output = redact('md', '[profile](https://example.com/Jane-Doe)', ['Jane-Doe']);

      expect(output).toBe('[profile](https://example.com/[PERSON_1])');
    });
  });

  test('escapes are added after the right placeholder when several are inserted', () => {
    const source = 'Jane Doe(PM) met John Roe and Ann Poe[2].';
    const doc = parseDocument('md', source);
    const result = sanitizeDocument(doc, doc.segments, [
      spanIn(doc.segments, 0, 'Jane Doe', 'PERSON'),
      spanIn(doc.segments, 0, 'John Roe', 'PERSON'),
      spanIn(doc.segments, 0, 'Ann Poe', 'PERSON'),
    ]);

    expect(result.ok && result.text).toBe('[PERSON_1]\\(PM) met [PERSON_2] and [PERSON_3]\\[2].');
  });

  test('rebuildMd without insertion positions returns the new value as given', () => {
    const doc: ParsedDocument = parseDocument('md', 'Jane Doe(PM)');
    const replacement: SegmentReplacement = { segmentIndex: 0, value: '[PERSON_1](PM)' };

    expect(rebuildMd(doc, [replacement]).text).toBe('[PERSON_1](PM)');
  });
});

describe('findMarkdownCodeRanges', () => {
  function covered(text: string): string[] {
    return findMarkdownCodeRanges(text).map((range) => text.slice(range.start, range.end));
  }

  test('finds inline spans, including ones delimited by longer backtick runs', () => {
    expect(covered('a `one` b ``two ` three`` c')).toEqual(['`one`', '``two ` three``']);
  });

  test('an unmatched backtick run is literal', () => {
    expect(covered('it`s not code and ``neither is this')).toEqual([]);
  });

  test('an escaped backtick does not open a span', () => {
    expect(covered('\\`not code` here')).toEqual([]);
  });

  test('an inline span does not cross a blank line', () => {
    expect(covered('open ` here\n\nclose ` there')).toEqual([]);
  });

  test('finds fenced blocks and HTML code, and does not look for inline spans inside them', () => {
    const text = 'before\n```\nfenced `tick\n```\nafter `inline` and <pre>pre `tick</pre>';

    expect(covered(text)).toEqual(['```\nfenced `tick\n```', '`inline`', '<pre>pre `tick</pre>']);
  });
});
