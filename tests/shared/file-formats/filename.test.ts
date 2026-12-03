import { emptyVaultData, updateRecord } from '../../../src/shared/identity-vault';
import {
  buildProjection,
  filenameSegment,
  parseDocument,
  rebuildFilename,
  sanitizeDocument,
  sanitizeFilenamePart,
  scanSegmentsFor,
  splitFilename,
} from '../../../src/shared/file-formats';
import { spanIn } from './helpers';

describe('splitFilename', () => {
  test.each([
    ['report.txt', 'report', '.txt'],
    ['Jane_Doe_contract.TXT', 'Jane_Doe_contract', '.TXT'],
    ['archive.tar.gz', 'archive.tar', '.gz'],
    ['README', 'README', ''],
    ['.env', '.env', ''],
    ['trailing.', 'trailing.', ''],
    ['', '', ''],
  ])('%j -> stem %j, extension %j', (name, stem, extension) => {
    expect(splitFilename(name)).toEqual({ stem, extension });
  });
});

describe('filenameSegment', () => {
  test('the stem is a segment of its own, with underscores shown to detectors as spaces', () => {
    const segment = filenameSegment('Jane_Doe_contract.txt', 5, 9);

    expect(segment).toEqual({
      index: 5,
      start: 0,
      end: 17,
      value: 'Jane_Doe_contract',
      scanValue: 'Jane Doe contract',
      role: 'filename',
      valueKind: 'string',
      record: 9,
    });
    expect(segment!.scanValue).toHaveLength(segment!.value.length);
  });

  test('a stem without underscores needs no scan value', () => {
    const segment = filenameSegment('jane.doe@example.com-notes.md', 0, 0);

    expect(segment?.value).toBe('jane.doe@example.com-notes');
    expect(segment).not.toHaveProperty('scanValue');
  });

  test('a name with no stem to scan gives no segment', () => {
    expect(filenameSegment('', 0, 0)).toBeNull();
    expect(filenameSegment('   .txt', 0, 0)).toBeNull();
  });
});

describe('scanSegmentsFor', () => {
  test('appends the file name after the document, in a record of its own', () => {
    const doc = parseDocument('csv', 'id,name\n1,Jane Doe\n');
    const { segments, filenameSegmentIndex } = scanSegmentsFor(doc, 'Jane_Doe.csv');

    expect(filenameSegmentIndex).toBe(4);
    expect(segments.slice(0, 4)).toEqual(doc.segments);
    expect(segments[4].role).toBe('filename');
    expect(segments[4].index).toBe(4);
    expect(buildProjection(segments).text).toBe('id | name |\n1 | Jane Doe |\nJane Doe');
  });

  test('without a file name the document is scanned alone', () => {
    const doc = parseDocument('txt', 'hello');

    expect(scanSegmentsFor(doc)).toEqual({ segments: doc.segments, filenameSegmentIndex: null });
  });

  test('an empty document still has its file name scanned', () => {
    const doc = parseDocument('txt', '');
    const { segments, filenameSegmentIndex } = scanSegmentsFor(doc, 'Jane_Doe.txt');

    expect(filenameSegmentIndex).toBe(0);
    expect(buildProjection(segments).text).toBe('Jane Doe');
  });
});

describe('sanitizeFilenamePart', () => {
  test('replaces every character a file name cannot hold', () => {
    expect(sanitizeFilenamePart('a/b\\c:d*e?f"g<h>i|j')).toBe('a_b_c_d_e_f_g_h_i_j');
    expect(sanitizeFilenamePart('tab\there\nnewline\u0000nul\u007fdel')).toBe('tab_here_newline_nul_del');
  });

  test('leaves a typed placeholder and ordinary text alone', () => {
    expect(sanitizeFilenamePart('[PERSON_1]')).toBe('[PERSON_1]');
    expect(sanitizeFilenamePart('Jordan Park (draft) #2')).toBe('Jordan Park (draft) #2');
  });
});

describe('rebuildFilename', () => {
  test('keeps the original name when nothing in it was replaced', () => {
    expect(rebuildFilename('Jane_Doe_contract.txt')).toBe('Jane_Doe_contract.txt');
    expect(rebuildFilename('report.txt', { segmentIndex: 0, value: 'report' })).toBe('report.txt');
  });

  test('keeps the extension exactly as written', () => {
    expect(rebuildFilename('Jane_Doe.TXT', { segmentIndex: 0, value: '[PERSON_1]' })).toBe('[PERSON_1].TXT');
    expect(rebuildFilename('Jane_Doe', { segmentIndex: 0, value: '[PERSON_1]' })).toBe('[PERSON_1]');
  });

  test('sanitizes only the inserted replacement when its position is known', () => {
    // The colon before the insertion was in the original name and is kept.
    const name = rebuildFilename('re: Jane Doe.txt', {
      segmentIndex: 0,
      value: 're: https://x.example/a?b',
      insertions: [{ sourceStart: 4, outStart: 4, outEnd: 25, replacement: 'https://x.example/a?b' }],
    });

    expect(name).toBe('re: https___x.example_a_b.txt');
  });

  test('sanitizes the whole stem when positions are not known', () => {
    expect(rebuildFilename('Jane Doe.txt', { segmentIndex: 0, value: 'a/b' })).toBe('a_b.txt');
  });

  test('never falls back to the original name when the new stem is unusable', () => {
    expect(rebuildFilename('Jane Doe.txt', { segmentIndex: 0, value: '' })).toBe('file.txt');
    expect(rebuildFilename('Jane Doe.txt', { segmentIndex: 0, value: ' .. ' })).toBe('file.txt');
  });
});

describe('renaming through sanitizeDocument', () => {
  test('an approved span in the stem renames the file and keeps the extension', () => {
    const doc = parseDocument('txt', 'Contract for Jane Doe.\n');
    const { segments, filenameSegmentIndex } = scanSegmentsFor(doc, 'Jane_Doe_contract.txt');
    const result = sanitizeDocument(
      doc,
      segments,
      [
        spanIn(segments, 0, 'Jane Doe', 'PERSON'),
        spanIn(segments, filenameSegmentIndex!, 'Jane Doe', 'PERSON'),
      ],
      { filename: 'Jane_Doe_contract.txt' },
    );

    expect(result.ok && result.text).toBe('Contract for [PERSON_1].\n');
    // The same identity gets the same token in the name as in the text.
    expect(result.ok && result.filename).toBe('[PERSON_1]_contract.txt');
  });

  test('the name is unchanged when no span in it was approved', () => {
    const doc = parseDocument('txt', 'Contract for Jane Doe.\n');
    const { segments } = scanSegmentsFor(doc, 'Jane_Doe_contract.txt');
    const result = sanitizeDocument(doc, segments, [spanIn(segments, 0, 'Jane Doe', 'PERSON')], {
      filename: 'Jane_Doe_contract.txt',
    });

    expect(result.ok && result.filename).toBe('Jane_Doe_contract.txt');
  });

  test('a synthetic value with characters a file name cannot hold is sanitized', () => {
    const doc = parseDocument('txt', 'x');
    const { segments, filenameSegmentIndex } = scanSegmentsFor(doc, 'notes Jane Doe.txt');
    const vault = emptyVaultData();
    const span = spanIn(segments, filenameSegmentIndex!, 'Jane Doe', 'PERSON');
    sanitizeDocument(doc, segments, [span], { vault: { data: vault, defaultMode: 'placeholder' } });
    updateRecord(vault, vault.records[0].id, { syntheticValue: 'J/P: "Park"' });
    updateRecord(vault, vault.records[0].id, { replacementMode: 'synthetic' });

    const result = sanitizeDocument(doc, segments, [span], {
      filename: 'notes Jane Doe.txt',
      vault: { data: vault, defaultMode: 'placeholder' },
    });

    expect(result.ok && result.filename).toBe('notes J_P_ _Park_.txt');
  });

  test('the file name does not reach the document text', () => {
    const doc = parseDocument('json', '{"a": "b"}');
    const { segments, filenameSegmentIndex } = scanSegmentsFor(doc, 'Jane_Doe.json');
    const result = sanitizeDocument(doc, segments, [spanIn(segments, filenameSegmentIndex!, 'Jane Doe', 'PERSON')], {
      filename: 'Jane_Doe.json',
    });

    expect(result.ok && result.text).toBe('{"a": "b"}');
    expect(result.ok && result.filename).toBe('[PERSON_1].json');
  });
});
