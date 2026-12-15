// The CLI's hash cache (file-layer §8.4): a per-user index that lets `asset push` and a folder push skip reading a
// file that provably did not change since it was hashed. A wrong hit is not caught by the server (the old hash may
// be stored, the batch answers `present`, no byte travels), so a hit needs ALL of:
//   1. a regular file on a local file system with stable inodes and fine timestamps (hash-trust.ts); elsewhere the
//      cache is off and every file is read;
//   2. device, inode, size, mtime and ctime all equal to the entry's (ctime catches an in-place edit followed by a
//      restored mtime: restoring it changes ctime);
//   3. both timestamps older than the moment the hashing began by more than 2 s and the granularity (git's "racy"
//      rule): a file touched in the instant it was hashed is read again;
//   4. the entry was written only when `stat` before and after the read was identical; a read whose stat moved is
//      done again once, and a file that keeps changing is refused, never given an unstable digest;
//   5. the entry's signature (hash-index.ts): an entry this user's CLI did not write is not trusted.
// With `trust: false` (`--verify`, FOLIWAKE_HASH_CACHE=off, the default when CI is set) no entry is trusted; fresh
// entries are still written. A durable pointer file is never written from a cached digest (folder-assets.ts reads
// the file again first). Residual assumption: whoever can set ctime (root, a clock change, a raw device write) can
// make a changed file look unchanged; `--verify` is the answer, as for git.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';

import { userCacheDir } from './cache-dir.js';
import { type Entry, type FileStat, INDEX_VERSION, indexSecret, keyOf, readIndex, writeIndex } from './hash-index.js';
import { cacheableFile } from './hash-trust.js';

/** A file's SHA-256 and size, and whether this call read its bytes. */
export interface Hashed {
  sha256: string;
  size: number;
  read: boolean;
}

export interface HashCacheOptions {
  /** The index file; default `<user cache folder>/hash-cache/v2.json` (its signing key beside it). */
  indexFile?: string;
  /** false: no entry is trusted, every file is read (`--verify`). */
  trust: boolean;
  /** A hit also needs an entry older than this (before a publish from a folder: 24 hours); default 0. */
  minAgeMs?: number;
  /** The clock, ns since the epoch (tests). */
  nowNs?: () => bigint;
  /** Called after a file was read, before it is stat-ed again (tests change the file here). */
  afterRead?: (file: string) => Promise<void>;
}

export interface HashCache {
  /** The file's SHA-256 and size: from a trusted entry, else read and hashed. */
  hash(file: string): Promise<Hashed>;
  /** How many file bytes this cache read so far. */
  bytesRead(): number;
  /** Writes the entries of this run into the index (merged with what another process wrote meanwhile). */
  save(): Promise<void>;
}

/** A file that kept changing while it was read: no digest is given for it. */
export class UnstableFileError extends Error {}

const NS_PER_MS = 1_000_000n;
/** Git's racy margin, plus a millisecond for the granularity of the trusted file systems (ns or µs). */
const RACY_MARGIN_NS = 2_001n * NS_PER_MS;
const READS = 2;

async function statOf(file: string): Promise<FileStat & { regular: boolean }> {
  const found = await stat(file, { bigint: true });
  const { dev, ino, size, mtimeNs, ctimeNs } = found;
  return { dev, ino, size, mtimeNs, ctimeNs, regular: found.isFile() };
}

const sameStat = (a: FileStat, b: FileStat): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

const latest = (a: bigint, b: bigint): bigint => (a > b ? a : b);

/** Rule 3: both timestamps are older than the hashing by more than the margin. */
const isSettled = (entry: Entry): boolean => entry.hashedAtNs - latest(entry.mtimeNs, entry.ctimeNs) > RACY_MARGIN_NS;

/** Reads and hashes the whole file, counting its bytes. */
async function digestOf(file: string, count: (bytes: number) => void): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 })) {
    const bytes = chunk as Buffer;
    hash.update(bytes);
    size += bytes.byteLength;
    count(bytes.byteLength);
  }
  return { sha256: hash.digest('hex'), size };
}

/** Whether `FOLIWAKE_HASH_CACHE` and `CI` let the cache be trusted: `--verify` never does. */
export function hashCacheTrusted(env: NodeJS.ProcessEnv, verify: boolean): boolean {
  if (verify) return false;
  const setting = env.FOLIWAKE_HASH_CACHE?.toLowerCase();
  if (setting === 'off') return false;
  if (setting === 'on') return true;
  return !env.CI;
}

/** The default index file of the hash cache. */
export const defaultHashIndex = (env: NodeJS.ProcessEnv = process.env): string =>
  path.join(userCacheDir(env), 'hash-cache', `v${INDEX_VERSION}.json`);

const wallClockNs = (): bigint => BigInt(Date.now()) * NS_PER_MS;

/** One read of the file with its stat before and after; `stable` when they are identical. */
interface ReadOnce {
  before: FileStat;
  after: FileStat;
  digest: { sha256: string; size: number };
  hashedAtNs: bigint;
  stable: boolean;
}

/** Opens the hash cache. */
export async function openHashCache(options: HashCacheOptions): Promise<HashCache> {
  const indexFile = options.indexFile ?? defaultHashIndex();
  const nowNs = options.nowNs ?? wallClockNs;
  const minAgeNs = BigInt(options.minAgeMs ?? 0) * NS_PER_MS;
  const secret = await indexSecret(indexFile).catch(() => null);
  const known = options.trust && secret ? await readIndex(indexFile, secret) : new Map<string, Entry>();
  const fresh = new Map<string, Entry>();
  let read = 0;

  // A trusted entry for the file as it is now, or null.
  function hit(found: FileStat): Entry | null {
    const entry = known.get(keyOf(found));
    if (!entry || !sameStat(entry, found) || !isSettled(entry)) return null;
    return nowNs() - entry.hashedAtNs > minAgeNs ? entry : null;
  }

  async function readOnce(file: string, before: FileStat): Promise<ReadOnce> {
    const hashedAtNs = nowNs();
    const digest = await digestOf(file, (bytes) => (read += bytes));
    await options.afterRead?.(file);
    const after = await statOf(file);
    const stable = sameStat(before, after) && BigInt(digest.size) === after.size;
    return { before, after, digest, hashedAtNs, stable };
  }

  // Rule 4: a read is used only when the file's stat did not move during it; once more, then refused.
  async function stableRead(file: string, first: FileStat): Promise<ReadOnce> {
    let before = first;
    for (let attempt = 1; ; attempt += 1) {
      const once = await readOnce(file, before);
      if (once.stable) return once;
      if (attempt >= READS) throw new UnstableFileError(`${file} kept changing while it was read; try again.`);
      before = await statOf(file);
    }
  }

  async function hash(file: string): Promise<Hashed> {
    const before = await statOf(file);
    if (!before.regular) throw new Error(`${file} is not a regular file`);
    const cacheable = await cacheableFile(file, before);
    const cached = cacheable ? hit(before) : null;
    if (cached) return { sha256: cached.sha256, size: Number(cached.size), read: false };
    const once = await stableRead(file, before);
    const entry = { ...once.after, sha256: once.digest.sha256, hashedAtNs: once.hashedAtNs };
    if (cacheable) fresh.set(keyOf(once.after), entry);
    return { ...once.digest, read: true };
  }

  async function save(): Promise<void> {
    if (fresh.size === 0 || secret === null) return;
    const merged = await readIndex(indexFile, secret);
    for (const [key, entry] of fresh) merged.set(key, entry);
    await writeIndex(indexFile, secret, merged);
  }

  return { hash, bytesRead: () => read, save };
}
