/**
 * @fileoverview Exercise the ZIP reader on archives laid out as CMS writes them, and on damaged ones.
 * @module tests/services/nppes/zip-member.test
 */
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { findZipMember, inflateZipMember } from '@/services/nppes/zip-member.js';
import { type ArchiveMember, zipArchive } from '../../helpers/cms-files.js';

const LIMIT = 1 << 20;
const signal = new AbortController().signal;

async function read(archive: Buffer, name: string, limitBytes = LIMIT): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of inflateZipMember(findZipMember(archive, name, limitBytes), signal)) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('latin1');
}

describe('ZIP member reader (#81)', () => {
  it('reads one member by exact name from an archive that uses data descriptors', async () => {
    const archive = zipArchive([
      { name: 'data.csv_fileheader', body: 'wrong' },
      { name: 'data.csv', body: 'right' },
    ]);
    expect(await read(archive, 'data.csv')).toBe('right');
  });

  it('reads past ZIP signatures inside the compressed data', async () => {
    const body = 'before PK\u0007\u0008 PK\u0001\u0002 PK\u0003\u0004 after';
    const archive = zipArchive([{ name: 'data.csv', body, level: 0 }]);
    // The signatures survive compression, where a forward scan would end the member at the first.
    expect(archive.indexOf('before PK\u0007\u0008')).toBeGreaterThan(0);
    expect(await read(archive, 'data.csv')).toBe(body);
  });

  it('reads a stored member and an archive that sizes its local headers', async () => {
    const stored = zipSync({ 'data.csv': [strToU8('stored'), { level: 0 }] });
    expect(await read(Buffer.from(stored), 'data.csv')).toBe('stored');
  });

  it('yields a large member in chunks', async () => {
    const body = 'x'.repeat(1_000_000);
    const member = findZipMember(zipArchive([{ name: 'data.csv', body }]), 'data.csv', LIMIT);
    const sizes: number[] = [];
    for await (const chunk of inflateZipMember(member, signal)) sizes.push(chunk.length);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(1_000_000);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(131_072);
  });

  const good: ArchiveMember = { name: 'data.csv', body: 'some CMS rows' };
  it.each([
    ['an HTML page', Buffer.from('<html><body>Service unavailable</body></html>'), /no central/],
    ['an empty body', Buffer.alloc(0), /no central directory/],
    ['a truncated download', zipArchive([good]).subarray(0, 40), /no central directory/],
    ['a missing member', zipArchive([{ ...good, name: 'other.csv' }]), /no member data\.csv/],
    ['a member listed twice', zipArchive([good, good]), /listed twice/],
    ['an empty member', zipArchive([{ ...good, body: '' }]), /declares 0 bytes/],
    [
      'a member over the limit',
      zipArchive([{ ...good, sizeBytes: LIMIT + 1 }]),
      /declares 1048577 bytes/,
    ],
    ['a member longer than declared', zipArchive([{ ...good, sizeBytes: 5 }]), /past its declared/],
    ['a member shorter than declared', zipArchive([{ ...good, sizeBytes: 99 }]), /size or CRC/],
    ['a CRC mismatch', zipArchive([{ ...good, crc: 1 }]), /size or CRC/],
  ] as const)('rejects %s', async (_, archive, message) => {
    await expect(read(archive, 'data.csv')).rejects.toThrow(message);
  });

  it('rejects a directory whose entries or offsets are damaged', async () => {
    const entry = zipArchive([good]).indexOf(Buffer.from([0x50, 0x4b, 1, 2]));
    const damage = (at: number, value: number) => {
      const archive = zipArchive([good]);
      archive.writeUInt32LE(value, at);
      return archive;
    };
    await expect(read(damage(entry, 0), 'data.csv')).rejects.toThrow(/damaged directory/);
    await expect(read(damage(entry + 42, 7), 'data.csv')).rejects.toThrow(/not where/);
    await expect(read(damage(entry + 42, 0xffffffff), 'data.csv')).rejects.toThrow(/not where/);
    await expect(read(damage(entry + 20, 0xffffffff), 'data.csv')).rejects.toThrow(/runs past/);
  });

  it('stops with the caller’s own reason when cancelled between chunks', async () => {
    const body = 'x'.repeat(1_000_000);
    const member = findZipMember(zipArchive([{ name: 'data.csv', body }]), 'data.csv', LIMIT);
    const caller = new AbortController();
    const reason = new DOMException('Caller cancelled', 'AbortError');
    let chunks = 0;
    const reading = (async () => {
      for await (const _ of inflateZipMember(member, caller.signal)) {
        chunks++;
        caller.abort(reason);
      }
    })();
    await expect(reading).rejects.toBe(reason);
    expect(chunks).toBe(1);
  });
});
