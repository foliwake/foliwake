// The user's local cache of stored files (file-layer §8.3): `<user cache folder>/files/sha256/<xx>/<hex>`, shared by
// every project of the user. A file enters it only after its SHA-256 was checked while it was written: a temporary
// file in the same folder, hashed as it arrives, renamed into place when the hash and size match, removed otherwise.
// `foliwake asset fetch` fills it, and so does `foliwake dev` with the files of the media catalog that pages link
// (src/server/dev-linked-cache.ts).
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { fileDigest } from '../../shared/file-digest.js';
import { userCacheDir } from './cache-dir.js';
import { withTemporary } from './folder.js';

export interface BlobCache {
  /** Where the file of this SHA-256 is (or would be). */
  pathOf(sha256: string): string;
  /** Whether the cache holds a file of this name and size (not read: for a listing). */
  has(sha256: string, bytes: number): Promise<boolean>;
  /** Whether the cache holds the file with exactly these bytes (read and hashed); a damaged copy is removed. */
  verified(sha256: string, bytes: number): Promise<boolean>;
  /** Writes the stream as the file of this SHA-256 and size; throws, keeping nothing, when its bytes differ. */
  put(sha256: string, bytes: number, body: Readable): Promise<string>;
}

/** The user's blob cache; `root` defaults to `<user cache folder>/files`. */
export function openBlobCache(root: string = path.join(userCacheDir(), 'files')): BlobCache {
  const pathOf = (sha256: string) => path.join(root, 'sha256', sha256.slice(0, 2), sha256);

  async function has(sha256: string, bytes: number): Promise<boolean> {
    const found = await stat(pathOf(sha256)).catch(() => null);
    return found !== null && found.isFile() && found.size === bytes;
  }

  async function verified(sha256: string, bytes: number): Promise<boolean> {
    if (!(await has(sha256, bytes))) return false;
    if ((await fileDigest(pathOf(sha256))).sha256 === sha256) return true;
    await rm(pathOf(sha256), { force: true });
    return false;
  }

  async function put(sha256: string, bytes: number, body: Readable): Promise<string> {
    const target = pathOf(sha256);
    await mkdir(path.dirname(target), { recursive: true });
    return withTemporary(target, async (temporary) => {
      const counted = await writeHashed(body, temporary);
      if (counted.sha256 !== sha256 || counted.size !== bytes) {
        throw new Error(`the downloaded file is not ${sha256} of ${bytes} bytes; nothing was kept`);
      }
      await rename(temporary, target);
      return target;
    });
  }

  return { pathOf, has, verified, put };
}

/** Streams `body` into `file`, hashing it as it passes. */
export async function writeHashed(body: Readable, file: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256');
  let size = 0;
  const tap = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      size += chunk.byteLength;
      done(null, chunk);
    },
  });
  await pipeline(body, tap, createWriteStream(file, { flags: 'wx' }));
  return { sha256: hash.digest('hex'), size };
}
