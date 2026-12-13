// A file's SHA-256 (and, where the platform has it, the MD5 a store gives it as its ETag), read in pieces: a large
// data file is hashed without being held whole in memory.
import { type Hash, createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

/** What one read of a file found: its size, its SHA-256 (hex) and its content ETag (null without MD5). */
export interface FileDigest {
  size: number;
  sha256: string;
  etag: string | null;
}

/** An MD5 hash, or null where MD5 is unavailable (FIPS). */
function md5OrNull(): Hash | null {
  try {
    return createHash('md5');
  } catch {
    return null;
  }
}

/** Reads `file` once and hashes it as it arrives. */
export async function fileDigest(file: string): Promise<FileDigest> {
  const sha256 = createHash('sha256');
  const md5 = md5OrNull();
  let size = 0;
  for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 })) {
    const bytes = chunk as Buffer;
    sha256.update(bytes);
    md5?.update(bytes);
    size += bytes.byteLength;
  }
  return { size, sha256: sha256.digest('hex'), etag: md5 ? `"${md5.digest('hex')}"` : null };
}
