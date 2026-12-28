import {
  MAX_ZIP_ENTRIES,
  MAX_ZIP_UNCOMPRESSED_BYTES,
  readZipEntries,
} from '../../../src/shared/file-formats/zip-reader';
import { buildZip } from './office-fixtures';

const text = (bytes: Uint8Array | undefined): string => new TextDecoder().decode(bytes);
const everything = (): boolean => true;

describe('readZipEntries', () => {
  test('reads stored and deflated entries, and lists every name whether read or not', async () => {
    const zip = buildZip([
      { name: 'a.txt', data: 'stored' },
      { name: 'dir/b.txt', data: 'deflated ✓', method: 8 },
      { name: 'skip.bin', data: 'never inflated' },
    ]);

    const result = await readZipEntries(zip, (path) => path.endsWith('.txt'));

    if (!result.ok) throw new Error(result.reason);
    expect(result.entryNames).toEqual(['a.txt', 'dir/b.txt', 'skip.bin']);
    expect([...result.entries.keys()]).toEqual(['a.txt', 'dir/b.txt']);
    expect(text(result.entries.get('a.txt'))).toBe('stored');
    expect(text(result.entries.get('dir/b.txt'))).toBe('deflated ✓');
  });

  test('normalizes names: backslashes become slashes and a leading slash goes', async () => {
    const result = await readZipEntries(buildZip([{ name: '\\word\\document.xml', data: 'x' }]), everything);

    expect(result.ok && result.entryNames).toEqual(['word/document.xml']);
  });

  test('an OLE2 compound file, which is what a password-protected document is, is encrypted', async () => {
    const ole = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...new Array(64).fill(0)]);

    expect(await readZipEntries(ole, everything)).toEqual({ ok: false, reason: 'encrypted' });
  });

  test('an entry with the encryption bit set is encrypted, even when it is not wanted', async () => {
    const zip = buildZip([{ name: 'a.txt', data: 'x' }, { name: 'locked.xml', data: 'y', flags: 0x01 }]);

    expect(await readZipEntries(zip, (path) => path === 'a.txt')).toEqual({ ok: false, reason: 'encrypted' });
  });

  test('a path that climbs out of the package is invalid', async () => {
    const zip = buildZip([{ name: '../outside.xml', data: 'x' }]);

    expect(await readZipEntries(zip, everything)).toEqual({ ok: false, reason: 'invalid' });
  });

  test('bytes that are not a ZIP are invalid', async () => {
    expect(await readZipEntries(new TextEncoder().encode('%PDF-1.7 not a zip at all'), everything)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(await readZipEntries(new Uint8Array(3), everything)).toEqual({ ok: false, reason: 'invalid' });
  });

  test('a compression method other than stored or deflate is invalid', async () => {
    const zip = buildZip([{ name: 'a.txt', data: 'x', method: 9 }]);

    expect(await readZipEntries(zip, everything)).toEqual({ ok: false, reason: 'invalid' });
  });

  test('a corrupted deflate stream is invalid', async () => {
    const zip = buildZip([{ name: 'a.txt', data: 'x', method: 8, payload: Uint8Array.from([0xff, 0xff, 0xff, 0xff]) }]);

    expect(await readZipEntries(zip, everything)).toEqual({ ok: false, reason: 'invalid' });
  });

  test('more entries than the cap is oversized before anything is read', async () => {
    const zip = buildZip(Array.from({ length: MAX_ZIP_ENTRIES + 1 }, (_, i) => ({ name: `${i}.txt`, data: '' })));
    const wanted = jest.fn(() => true);

    expect(await readZipEntries(zip, wanted)).toEqual({ ok: false, reason: 'oversized' });
    expect(wanted).not.toHaveBeenCalled();
  });

  test('an entry that claims a compression ratio past the cap is oversized without being inflated', async () => {
    const zip = buildZip([{ name: 'bomb.xml', data: 'a'.repeat(1_000_000), method: 8 }]);

    expect(await readZipEntries(zip, everything)).toEqual({ ok: false, reason: 'oversized' });
  });

  test('a header that lies about its size is caught as the stream is counted', async () => {
    // Claims 1000 bytes, which passes the declared-size and ratio checks; inflates to 9 MiB.
    const zip = buildZip([
      { name: 'bomb.xml', data: new Uint8Array(9 * 1024 * 1024), method: 8, claim: { uncompressedSize: 1000 } },
    ]);

    expect(await readZipEntries(zip, everything)).toEqual({ ok: false, reason: 'oversized' });
  });

  test('stored entries count against the same total budget', async () => {
    const half = new Uint8Array(MAX_ZIP_UNCOMPRESSED_BYTES / 2 + 1);
    const zip = buildZip([{ name: 'a.bin', data: half }, { name: 'b.bin', data: half }]);

    expect(await readZipEntries(zip, everything)).toEqual({ ok: false, reason: 'oversized' });
    expect((await readZipEntries(zip, (path) => path === 'a.bin')).ok).toBe(true);
  });
});
