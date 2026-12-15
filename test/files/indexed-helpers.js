// Indexed files for the engine's tests: a good one of any size, and copies with one broken part. Records have random
// payloads, so a file is as large as its payloads and has blocks behind its 64 KiB head.
import { randomBytes } from 'node:crypto';

import { encodeKey, writeIndexedFile } from '@foliwake/indexed-file';

import { resolveDataSettings } from '../../dist/sites/file-settings.js';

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
