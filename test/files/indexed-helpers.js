// Indexed files for the engine's tests: a good one of any size, and copies with one broken part. Records have random
// payloads, so a file is as large as its payloads and has blocks behind its 64 KiB head.
import { randomBytes } from 'node:crypto';

import { crc32, encodeKey, storedDeflate, writeIndexedFile } from '@foliwake/indexed-file';

import { resolveDataSettings } from '../../dist/sites/file-settings.js';
import { oneLevel, rawBlock } from '../indexed-file/craft.js';

export const FWIX_TYPE = 'application/vnd.foliwake.fwix';
export const KEY = [{ name: 'id', type: 'u64' }];

/** A site that takes indexed files, at their default limit, with room for them in a release. */
export const INDEXED_DATA = resolveDataSettings({ files: { allow: ['indexed'] } });

/** A valid indexed file of `records` records with `payloadBytes` random bytes each. */
export async function indexedFile({ records = 400, payloadBytes = 1000, payload = null } = {}) {
  const meta = { key: KEY, payload: 'bytes', tag: 'test/1' };
  const list = Array.from({ length: records }, (_, id) => ({
    key: encodeKey(KEY, [id]),
    payload: payload ?? randomBytes(payloadBytes),
  }));
  return Buffer.from(await writeIndexedFile(meta, list));
}

/** The same file with one bit of its last block changed: its first 64 KiB, so its head check, stay good. */
export function withBrokenTail(bytes) {
  if (bytes.length <= 2 * 65_536) throw new Error('the last block must be behind the head');
  const broken = Buffer.from(bytes);
  broken[broken.length - 12] ^= 1;
  return broken;
}

/** The same file with one bit of its header changed. */
export function withBrokenHead(bytes) {
  const broken = Buffer.from(bytes);
  broken[40] ^= 1;
  return broken;
}

/** A gzip member of stored blocks: its size follows from its content's length alone. */
function storedMember(raw) {
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(crc32(raw), 0);
  trailer.writeUInt32LE(raw.length, 4);
  return Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff]), storedDeflate(raw), trailer]);
}

// `lengths`: the payload of each record, one record a block.
function fileOfPayloads(lengths) {
  const meta = { format: 'fwix/2', key: KEY, payload: 'bytes', tag: 'test/1', writer: 'fwix-writer/1' };
  const blocks = lengths.map((length, id) => [{ key: encodeKey(KEY, [id]), payload: randomBytes(length) }]);
  const blockMembers = blocks.map((records) => storedMember(rawBlock(records, 8)));
  return Buffer.from(oneLevel(meta, blocks, { blockMembers }));
}

/** A valid indexed file of exactly `size` bytes (some megabytes or more), of random payloads. */
export function indexedFileOfSize(size) {
  const payload = 1_000_000;
  const full = Math.floor(size / payload) - 1;
  // What is left, one to two million bytes, goes into two blocks: a block holds at most 1 MiB.
  const half = Math.floor((size - full * payload) / 2);
  const lengths = [...Array(full).fill(payload), half];
  let grown = half;
  // Each 65 535 bytes more take one more stored block, of 5 bytes: corrected from the file that came out.
  for (let round = 0; round < 8; round += 1) {
    const bytes = fileOfPayloads([...lengths, grown]);
    if (bytes.length === size) return bytes;
    grown += size - bytes.length;
  }
  throw new Error(`no file of exactly ${size} bytes`);
}
