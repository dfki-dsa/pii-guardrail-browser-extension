import { emptyVaultData, updateRecord } from '../../../src/shared/identity-vault';
import {
  parseCsv,
  parseDocument,
  rebuildCsv,
  rebuildDocument,
  sanitizeDocument,
  sniffCsvDelimiter,
  startsWithFormulaTrigger,
  verifyCsvEquivalence,
  verifyEquivalence,
  type Segment,
  type SegmentReplacement,
} from '../../../src/shared/file-formats';
import { spanIn } from './helpers';

function values(segments: readonly Segment[]): string[] {
  return segments.map((segment) => segment.value);
}

function rows(segments: readonly Segment[]): string[][] {
  const out: string[][] = [];
  for (const segment of segments) {
    (out[segment.record] ??= []).push(segment.value);
  }
  return out;
}

function replace(segmentIndex: number, value: string): SegmentReplacement {
  return { segmentIndex, value };
}

const AWKWARD_CSV = [
  '',
  'a,b,c\n1,2,3\n',
  'a,b,c\r\n1,2,3\r\n',
  'a,b,c\r1,2,3\r',
  'no,trailing,newline\n1,2,3',
  'a;b;c\n1;2;3\n',
  'a\tb\tc\n1\t2\t3\n',
  'a|b|c\n1|2|3\n',
  'name,note\n"Doe, Jane","said ""hi"""\n',
  'name,note\r\n"Jane","line one\r\nline two"\r\n"John","line one\nline two"\r\n',
  'ragged,rows\n1\n1,2,3,4\n,\n',
  'blank,lines\n\n1,2\n\n',
  'trailing,delimiter,\n1,2,\n',
  'ends,with,delimiter\n1,2,',
  ' spaced , cells ,\t\n " not a quote" , x \n',
  'quote"inside,unquoted\n1,2\n',
  'single column\nJane Doe\nJohn Roe\n',
  '"",""\n"",""\n',
  'Zoë;Müller;日本\n😀;é;ü\n',
];

describe('.csv identity', () => {
  test.each(AWKWARD_CSV)('rebuilds %j unchanged when nothing is replaced', (source) => {
    const doc = parseDocument('csv', source);

    expect(doc.fallbackPlainText).toBe(false);
    expect(rebuildDocument(doc, []).text).toBe(source);
    expect(verifyEquivalence(doc, source)).toEqual({ ok: true });
  });

  test('every segment range holds exactly its encoded cell', () => {
    const source = 'name,note\n"Doe, Jane","said ""hi"""\nplain,cell\n';
    const doc = parseCsv(source);

    expect(doc.segments.map((segment) => source.slice(segment.start, segment.end))).toEqual([
      'name',
      'note',
      '"Doe, Jane"',
      '"said ""hi"""',
      'plain',
      'cell',
    ]);
    expect(values(doc.segments)).toEqual(['name', 'note', 'Doe, Jane', 'said "hi"', 'plain', 'cell']);
    expect(doc.segments.map((segment) => segment.quoted)).toEqual([false, false, true, true, false, false]);
  });
});

describe('delimiter sniffing', () => {
  test.each([
    ['a,b,c\n1,2,3\n', ','],
    ['a;b;c\n1;2;3\n', ';'],
    ['a\tb\tc\n1\t2\t3\n', '\t'],
    ['a|b|c\n1|2|3\n', '|'],
  ])('finds the delimiter of %j', (source, delimiter) => {
    expect(sniffCsvDelimiter(source)).toBe(delimiter);
    expect(parseCsv(source).delimiter).toBe(delimiter);
  });

  test('prefers the delimiter with consistent column counts', () => {
    // Commas appear in the text, but only semicolons split every row alike.
    const source = 'name;note\nDoe, Jane;hello, world, again\nRoe;plain\n';

    expect(sniffCsvDelimiter(source)).toBe(';');
    expect(rows(parseCsv(source).segments)).toEqual([
      ['name', 'note'],
      ['Doe, Jane', 'hello, world, again'],
      ['Roe', 'plain'],
    ]);
  });

  test('ignores delimiters inside quoted cells', () => {
    const source = '"a;b","c;d"\n"e;f","g;h"\n';

    expect(sniffCsvDelimiter(source)).toBe(',');
  });

  test('reads a file with no delimiter at all as one column', () => {
    const doc = parseCsv('Jane Doe\nJohn Roe\n');

    expect(doc.fallbackPlainText).toBe(false);
    expect(rows(doc.segments)).toEqual([['Jane Doe'], ['John Roe']]);
  });
});

describe('RFC 4180 parsing', () => {
  test('quoted cells keep delimiters, doubled quotes and line breaks', () => {
    const source = 'id,text\r\n1,"a, b"\r\n2,"say ""hi"""\r\n3,"line one\r\nline two"\r\n4,"lf\nonly"\r\n';
    const doc = parseCsv(source);

    expect(rows(doc.segments)).toEqual([
      ['id', 'text'],
      ['1', 'a, b'],
      ['2', 'say "hi"'],
      ['3', 'line one\r\nline two'],
      ['4', 'lf\nonly'],
    ]);
  });

  test('ragged rows and empty cells are kept as they are', () => {
    const doc = parseCsv('a,b,c\n1\n1,2,3,4\n,,\n');

    expect(rows(doc.segments)).toEqual([['a', 'b', 'c'], ['1'], ['1', '2', '3', '4'], ['', '', '']]);
  });

  test('a trailing newline does not add a record; a trailing delimiter adds an empty cell', () => {
    expect(rows(parseCsv('a,b\n1,2\n').segments)).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    expect(rows(parseCsv('a,b\n1,').segments)).toEqual([
      ['a', 'b'],
      ['1', ''],
    ]);
  });

  test('each cell knows its record and column', () => {
    const doc = parseCsv('a,b\n1,2\n');

    expect(doc.segments.map((segment) => [segment.record, segment.column])).toEqual([
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
    ]);
  });
});

describe('header detection', () => {
  test('a row of labels above data-shaped columns is a header', () => {
    const doc = parseCsv('name,email,phone\nJane Doe,jane@example.com,555 0100\nJohn Roe,john@example.com,555 0101\n');

    expect(doc.hasHeader).toBe(true);
    expect(doc.segments.slice(0, 3).map((segment) => segment.role)).toEqual(['header', 'header', 'header']);
    expect(doc.segments.slice(3).every((segment) => segment.role === 'value')).toBe(true);
  });

  test('a table of text only has no header: every cell is a value', () => {
    // Nothing tells "name,city" apart from two more names, and calling a data
    // row a header would leave an NER hit on it unselected.
    const doc = parseCsv('jordan,berlin\nmaria,paris\n');

    expect(doc.hasHeader).toBe(false);
    expect(doc.segments.every((segment) => segment.role === 'value')).toBe(true);
  });

  test('a first row holding data is not a header', () => {
    expect(parseCsv('Jane Doe,jane@example.com\nJohn Roe,john@example.com\n').hasHeader).toBe(false);
    expect(parseCsv('2024,100\n2025,200\n').hasHeader).toBe(false);
    expect(parseCsv('name,name\nJane,1\n').hasHeader).toBe(false);
    expect(parseCsv('name,\nJane,1\n').hasHeader).toBe(false);
  });

  test('a single record is not a header', () => {
    expect(parseCsv('name,email\n').hasHeader).toBe(false);
  });
});

describe('re-encoding changed cells', () => {
  const source = 'id,name,note\n1,Jane Doe,"hello"\n2,John Roe,plain\n';
  // Segments: 0 id, 1 name, 2 note, 3 "1", 4 Jane Doe, 5 hello, 6 "2", 7 John Roe, 8 plain

  test('an unquoted cell stays unquoted when the new value needs no quoting', () => {
    const doc = parseCsv(source);

    expect(rebuildCsv(doc, [replace(4, '[PERSON_1]')]).text).toBe(
      'id,name,note\n1,[PERSON_1],"hello"\n2,John Roe,plain\n',
    );
  });

  test('a cell that was quoted stays quoted', () => {
    const doc = parseCsv(source);

    expect(rebuildCsv(doc, [replace(5, 'bye')]).text).toBe('id,name,note\n1,Jane Doe,"bye"\n2,John Roe,plain\n');
  });

  test.each([
    ['the delimiter', 'Park, Jordan', '"Park, Jordan"'],
    ['a quote', 'Jordan "JP" Park', '"Jordan ""JP"" Park"'],
    ['a line feed', 'Jordan\nPark', '"Jordan\nPark"'],
    ['a carriage return', 'Jordan\rPark', '"Jordan\rPark"'],
  ])('a new value holding %s is quoted', (_what, value, encoded) => {
    const doc = parseCsv(source);
    const replacements = [replace(4, value)];
    const output = rebuildCsv(doc, replacements).text;

    expect(output).toBe(`id,name,note\n1,${encoded},"hello"\n2,John Roe,plain\n`);
    expect(verifyCsvEquivalence(doc, output, replacements)).toEqual({ ok: true });
    expect(parseCsv(output).segments[4].value).toBe(value);
  });

  test('quotes by the file’s own delimiter, not by the comma', () => {
    const doc = parseCsv('id;name\n1;Jane Doe\n');

    expect(rebuildCsv(doc, [replace(3, 'Park, Jordan')]).text).toBe('id;name\n1;Park, Jordan\n');
    expect(rebuildCsv(doc, [replace(3, 'Park; Jordan')]).text).toBe('id;name\n1;"Park; Jordan"\n');
  });

  test('untouched cells keep their source bytes, odd quoting included', () => {
    const odd = 'a,b\n"needlessly quoted",un"usual\nJane Doe,x\n';
    const doc = parseCsv(odd);

    expect(rebuildCsv(doc, [replace(4, '[PERSON_1]')]).text).toBe(
      'a,b\n"needlessly quoted",un"usual\n[PERSON_1],x\n',
    );
  });

  test('a replacement equal to the current value changes nothing', () => {
    const doc = parseCsv(source);

    expect(rebuildCsv(doc, [replace(5, 'hello')]).text).toBe(source);
  });

  test('several changed cells are spliced in document order whatever order they are given in', () => {
    const doc = parseCsv(source);

    expect(rebuildCsv(doc, [replace(7, '[PERSON_2]'), replace(4, '[PERSON_1]')]).text).toBe(
      'id,name,note\n1,[PERSON_1],"hello"\n2,[PERSON_2],plain\n',
    );
  });
});

describe('formula injection', () => {
  test.each(['=1+1', '+49 30 5550100', '-5', '@SUM(A1)', '\tx', '\rx', '  =cmd', ' \t+1'])(
    '%j starts with a formula trigger',
    (value) => {
      expect(startsWithFormulaTrigger(value)).toBe(true);
    },
  );

  test.each(['[PHONE_1]', 'Jordan Park', '0171 1234567', "'=1+1", '', 'a=b', '  plain'])(
    '%j does not',
    (value) => {
      expect(startsWithFormulaTrigger(value)).toBe(false);
    },
  );

  test('a replacement that would start a formula is prefixed with an apostrophe', () => {
    const doc = parseCsv('id,phone\n1,0171 1234567\n');
    const replacements = [replace(3, '+49 30 5550100')];
    const result = rebuildCsv(doc, replacements);

    expect(result.text).toBe("id,phone\n1,'+49 30 5550100\n");
    expect(result.formulaGuarded).toEqual([3]);
    expect(verifyCsvEquivalence(doc, result.text, replacements)).toEqual({ ok: true });
  });

  test.each(['=HYPERLINK("http://x","y")', '-1', '@x', '\tx'])(
    'guards a new value of %j in a cell that was inert',
    (value) => {
      const doc = parseCsv('id,name\n1,Jane Doe\n');
      const result = rebuildCsv(doc, [replace(3, value)]);

      expect(result.formulaGuarded).toEqual([3]);
      expect(startsWithFormulaTrigger(parseCsv(result.text).segments[3].value)).toBe(false);
      expect(parseCsv(result.text).segments[3].value).toBe(`'${value}`);
    },
  );

  test('a cell that already started with a trigger is not given one more character', () => {
    const doc = parseCsv('id,phone\n1,+49 171 1234567\n');
    const result = rebuildCsv(doc, [replace(3, '+49 30 5550100')]);

    expect(result.text).toBe('id,phone\n1,+49 30 5550100\n');
    expect(result.formulaGuarded).toEqual([]);
  });

  test('a typed placeholder never needs the guard', () => {
    const doc = parseCsv('id,phone\n1,0171 1234567\n');
    const result = rebuildCsv(doc, [replace(3, '[PHONE_1]')]);

    expect(result.text).toBe('id,phone\n1,[PHONE_1]\n');
    expect(result.formulaGuarded).toEqual([]);
  });

  test('the guard applies through the real replacement path with a synthetic value', () => {
    const doc = parseCsv('id,phone\n1,0171 1234567\n');
    const vault = emptyVaultData();
    // Seed the identity with a synthetic value that starts with "+".
    const seeded = sanitizeDocument(doc, doc.segments, [spanIn(doc.segments, 3, '0171 1234567', 'PHONE')], {
      vault: { data: vault, defaultMode: 'placeholder' },
    });
    expect(seeded.ok).toBe(true);
    updateRecord(vault, vault.records[0].id, { syntheticValue: '+49 30 5550100' });
    updateRecord(vault, vault.records[0].id, { replacementMode: 'synthetic' });

    const result = sanitizeDocument(doc, doc.segments, [spanIn(doc.segments, 3, '0171 1234567', 'PHONE')], {
      vault: { data: vault, defaultMode: 'placeholder' },
    });

    expect(result.ok && result.text).toBe("id,phone\n1,'+49 30 5550100\n");
    expect(result.ok && result.formulaGuarded).toEqual([3]);
  });
});

describe('structural equivalence', () => {
  const source = 'id,name\n1,Jane Doe\n2,John Roe\n';

  test('accepts the codec’s own rewrite', () => {
    const doc = parseCsv(source);
    const replacements = [replace(3, 'Park, Jordan'), replace(5, '[PERSON_2]')];

    expect(verifyCsvEquivalence(doc, rebuildCsv(doc, replacements).text, replacements)).toEqual({ ok: true });
  });

  test('rejects an output with an extra column in one row', () => {
    const doc = parseCsv(source);
    const result = verifyCsvEquivalence(doc, 'id,name\n1,Park, Jordan\n2,John Roe\n', [replace(3, 'Park, Jordan')]);

    expect(result.ok).toBe(false);
  });

  test('rejects an output with a missing or an extra row', () => {
    const doc = parseCsv(source);

    expect(verifyCsvEquivalence(doc, 'id,name\n1,Jane Doe\n').ok).toBe(false);
    expect(verifyCsvEquivalence(doc, `${source}3,Extra\n`).ok).toBe(false);
  });

  test('rejects an output where a row was split by an unquoted line break', () => {
    const doc = parseCsv(source);

    expect(verifyCsvEquivalence(doc, 'id,name\n1,Jordan\nPark\n2,John Roe\n', [replace(3, 'Jordan\nPark')]).ok).toBe(
      false,
    );
  });

  test('rejects an output whose cell does not read back as written', () => {
    const doc = parseCsv(source);

    expect(verifyCsvEquivalence(doc, 'id,name\n1,Someone Else\n2,John Roe\n', [replace(3, '[PERSON_1]')]).ok).toBe(
      false,
    );
    expect(verifyCsvEquivalence(doc, 'id,name\n1,"broken\n2,John Roe\n').ok).toBe(false);
  });
});

describe('plain-text fallback', () => {
  const broken = 'id,name\n1,"Jane Doe\n2,John Roe\n';

  test('a file that cannot be delimited becomes one block of text', () => {
    const doc = parseCsv(broken);

    expect(doc.fallbackPlainText).toBe(true);
    expect(doc.fallbackReason).toMatch(/could not be read/);
    expect(doc.segments).toHaveLength(1);
    expect(doc.segments[0].value).toBe(broken);
    expect(rebuildDocument(doc, []).text).toBe(broken);
  });

  test('text after a closing quote is also unparseable', () => {
    expect(parseCsv('a,b\n"x"y,z\n').fallbackPlainText).toBe(true);
  });

  test('replacements are typed placeholders even when the vault says synthetic', () => {
    const doc = parseCsv(broken);
    const vault = emptyVaultData();
    const result = sanitizeDocument(
      doc,
      doc.segments,
      [spanIn(doc.segments, 0, 'Jane Doe', 'PERSON'), spanIn(doc.segments, 0, 'John Roe', 'PERSON')],
      { vault: { data: vault, defaultMode: 'synthetic' } },
    );

    expect(vault.records[0].replacementMode).toBe('synthetic');
    expect(vault.records[0].syntheticValue).not.toBe('');
    expect(result.ok && result.text).toBe('id,name\n1,"[PERSON_1]\n2,[PERSON_2]\n');
  });

  test('the same file read as a table would have used the synthetic value', () => {
    const doc = parseCsv('id,name\n1,Jane Doe\n');
    const vault = emptyVaultData();
    const result = sanitizeDocument(doc, doc.segments, [spanIn(doc.segments, 3, 'Jane Doe', 'PERSON')], {
      vault: { data: vault, defaultMode: 'synthetic' },
    });

    expect(result.ok && result.text).toBe(`id,name\n1,${vault.records[0].syntheticValue}\n`);
  });
});
