/**
 * @fileoverview Read one member of a CMS ZIP archive held in memory, inflated off the event loop.
 * Position, sizes and CRC come from the central directory. CMS writes data descriptors, so the
 * local header holds zeros, and a forward scan can take compressed bytes for the next record.
 * @module services/nppes/zip-member
 */
import { crc32, createInflateRaw } from 'node:zlib';

const LOCAL_HEADER = 0x04034b50;
const DIRECTORY_ENTRY = 0x02014b50;
const END_OF_DIRECTORY = Buffer.from([0x50, 0x4b, 5, 6]);
const STORED = 0;
const DEFLATED = 8;
const CHUNK_SIZE_BYTES = 128 << 10;

/** A member as the central directory describes it. `data` views the archive. */
export interface ZipMember {
  crc: number;
  data: Buffer;
  deflated: boolean;
  sizeBytes: number;
}

function check(valid: unknown, what: string): asserts valid {
  if (!valid) throw new Error(`Unexpected CMS ZIP archive: ${what}.`);
}

/**
 * Locate `name` without inflating it. Throws when the archive is not a ZIP, or the member is
 * missing, listed twice, or declares more than `limitBytes` inflated.
 */
export function findZipMember(archive: Buffer, name: string, limitBytes: number): ZipMember {
  const end = archive.lastIndexOf(END_OF_DIRECTORY);
  check(end >= 0 && end + 22 <= archive.length, 'no central directory');
  let member: ZipMember | undefined;
  let entry = archive.readUInt32LE(end + 16);
  for (let left = archive.readUInt16LE(end + 10); left > 0; left--) {
    check(
      entry + 46 <= end && archive.readUInt32LE(entry) === DIRECTORY_ENTRY,
      'damaged directory',
    );
    const nameEnd = entry + 46 + archive.readUInt16LE(entry + 28);
    if (archive.toString('utf8', entry + 46, nameEnd) === name) {
      check(!member, `${name} is listed twice`);
      member = describeMember(archive, entry, name, limitBytes);
    }
    entry = nameEnd + archive.readUInt16LE(entry + 30) + archive.readUInt16LE(entry + 32);
  }
  check(member, `no member ${name}`);
  return member;
}

function describeMember(
  archive: Buffer,
  entry: number,
  name: string,
  limitBytes: number,
): ZipMember {
  const method = archive.readUInt16LE(entry + 10);
  const compressedBytes = archive.readUInt32LE(entry + 20);
  const sizeBytes = archive.readUInt32LE(entry + 24);
  const header = archive.readUInt32LE(entry + 42);
  check(method === DEFLATED || method === STORED, `${name} uses compression method ${method}`);
  check(sizeBytes > 0 && sizeBytes <= limitBytes, `${name} declares ${sizeBytes} bytes`);
  check(
    header + 30 <= entry && archive.readUInt32LE(header) === LOCAL_HEADER,
    `${name} is not where the directory says`,
  );
  const start = header + 30 + archive.readUInt16LE(header + 26) + archive.readUInt16LE(header + 28);
  check(start + compressedBytes <= archive.length, `${name} runs past the archive`);
  return {
    crc: archive.readUInt32LE(entry + 16),
    data: archive.subarray(start, start + compressedBytes),
    deflated: method === DEFLATED,
    sizeBytes,
  };
}

/**
 * Inflate a member in chunks. The size and CRC are checked after the last one, so nothing read
 * from the member counts until the loop over it has finished.
 */
export async function* inflateZipMember(
  { crc, data, deflated, sizeBytes }: ZipMember,
  signal: AbortSignal,
): AsyncGenerator<Buffer, void, undefined> {
  signal.throwIfAborted();
  let readBytes = 0;
  let sum = 0;
  const chunks: AsyncIterable<Buffer> | Buffer[] = deflated
    ? createInflateRaw({ chunkSize: CHUNK_SIZE_BYTES }).end(data)
    : [data];
  for await (const chunk of chunks) {
    signal.throwIfAborted();
    readBytes += chunk.length;
    check(readBytes <= sizeBytes, 'a member inflates past its declared size');
    sum = crc32(chunk, sum);
    yield chunk;
  }
  check(readBytes === sizeBytes && sum === crc, 'a member fails its size or CRC check');
}
