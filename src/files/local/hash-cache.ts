// The CLI's hash cache (file-layer §8.4): a per-user index that lets `asset push` and a folder push skip reading a
// file that provably did not change since it was hashed. A wrong hit is not caught by the server (the old hash may
// be stored, the batch answers `present`, no byte travels), so a hit needs ALL of:
//   1. a regular file on a local file system with stable inodes and fine timestamps: an allow-list of file system
//      types; Windows, network mounts, FAT, exFAT and anything unknown keep the cache off (every file is read);
//   2. device, inode, size, mtime and ctime all equal to the entry's (ctime catches an in-place edit followed by a
//      restored mtime: restoring it changes ctime);
//   3. both timestamps older than the moment the hashing began by more than the timestamp granularity plus 2 s
//      (git's "racy" rule): a file touched in the instant it was hashed is read again;
//   4. the entry was written only when `stat` before and after the read was identical.
// Anything else is a miss and the file is read. With `trust: false` (`--verify`, FOLIWAKE_HASH_CACHE=off, the
// default when CI is set) no entry is trusted; fresh entries are still written. The index is a cache: losing it, or
// two processes racing on it, costs reads only. Residual assumption: whoever can set ctime (root, a clock change, a
// raw device write) can make a changed file look unchanged; `--verify` is the answer, as for git.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { userCacheDir } from './cache-dir.js';

/** What `stat` says of a file, as the cache compares it. */
interface FileStat {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface Entry extends FileStat {
  sha256: string;
  /** When the read that hashed the file began, ns since the epoch. */
  hashedAtNs: bigint;
}

/** A file's SHA-256 and size, and whether this call read its bytes. */
export interface Hashed {
  sha256: string;
  size: number;
  read: boolean;
}

export interface HashCacheOptions {
  /** The index file; default `<user cache folder>/hash-cache/v1.json`. */
  indexFile?: string;
  /** false: no entry is trusted, every file is read (`--verify`). */
  trust: boolean;
  /** A hit also needs an entry older than this (before a publish from a folder: 24 hours); default 0. */
  minAgeMs?: number;
  /** The clock, ns since the epoch (tests). */
  nowNs?: () => bigint;
}

export interface HashCache {
  /** The file's SHA-256 and size: from a trusted entry, else read and hashed. */
  hash(file: string): Promise<Hashed>;
  /** How many file bytes this cache read so far. */
  bytesRead(): number;
  /** Writes the entries of this run into the index (merged with what another process wrote meanwhile). */
  save(): Promise<void>;
}

const NS_PER_MS = 1_000_000n;
const NS_PER_S = 1_000_000_000n;
/** Git's racy margin. */
const RACY_MARGIN_NS = 2n * NS_PER_S;
/** The most entries the index keeps (the newest); an old entry costs one read when its file comes back. */
const MAX_ENTRIES = 100_000;
const INDEX_VERSION = 1;

/**
 * File system types (statfs `f_type`) whose inodes are stable and whose timestamps the rule can trust, with their
 * timestamp granularity in ns. Linux magic numbers are stable kernel constants. The macOS numbers are the ones this
 * engine was checked on (APFS 26 on macOS 26) **[unconfirmed for other macOS releases]**; an unknown number keeps
 * the cache off, never on.
 */
const LINUX_FILE_SYSTEMS: ReadonlyMap<number, bigint> = new Map([
  [0xef53, 1n], // ext2, ext3, ext4
  [0x58465342, 1n], // xfs
  [0x9123683e, 1n], // btrfs
  [0x01021994, 1n], // tmpfs
  [0x2fc12fc1, 1n], // zfs
  [0x794c7630, 1n], // overlayfs (containers)
  [0xf2f52010, 1n], // f2fs
]);
const DARWIN_FILE_SYSTEMS: ReadonlyMap<number, bigint> = new Map([
  [26, 1n], // apfs
  [17, NS_PER_S], // hfs (HFS+ keeps whole seconds)
]);

/** The timestamp granularity of the file system holding `file`, in ns; null when the cache must stay off there. */
async function granularityOf(file: string): Promise<bigint | null> {
  const table =
    process.platform === 'linux' ? LINUX_FILE_SYSTEMS : process.platform === 'darwin' ? DARWIN_FILE_SYSTEMS : null;
  if (table === null) return null;
  const found = await statfs(file).catch(() => null);
  return found === null ? null : (table.get(found.type) ?? null);
}

async function statOf(file: string): Promise<FileStat & { regular: boolean }> {
  const found = await stat(file, { bigint: true });
  const { dev, ino, size, mtimeNs, ctimeNs } = found;
  return { dev, ino, size, mtimeNs, ctimeNs, regular: found.isFile() };
}

const keyOf = (found: FileStat): string => `${found.dev}:${found.ino}`;

const sameStat = (a: FileStat, b: FileStat): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

const latest = (a: bigint, b: bigint): bigint => (a > b ? a : b);

/** Rule 3: both timestamps are older than the hashing by more than the granularity plus 2 s. */
const isSettled = (entry: Entry, granularity: bigint): boolean =>
  entry.hashedAtNs - latest(entry.mtimeNs, entry.ctimeNs) > RACY_MARGIN_NS + granularity;

// One entry as the index file keeps it: `size mtimeNs ctimeNs hashedAtNs sha256`, keyed by `dev:ino`.
function entryText(entry: Entry): string {
  return `${entry.size} ${entry.mtimeNs} ${entry.ctimeNs} ${entry.hashedAtNs} ${entry.sha256}`;
}

const NUMBER = /^[0-9]+$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function entryOf(key: string, text: unknown): Entry | null {
  const [dev, ino] = key.split(':');
  const fields = typeof text === 'string' ? text.split(' ') : [];
  const [size, mtime, ctime, hashedAt, sha256] = fields;
  const numbers = [dev, ino, size, mtime, ctime, hashedAt];
  if (fields.length !== 5 || !numbers.every((value) => NUMBER.test(value ?? ''))) return null;
  if (!SHA256_HEX.test(sha256 ?? '')) return null;
  const [d, i, s, m, c, h] = numbers.map((value) => BigInt(value as string)) as bigint[];
  return { dev: d!, ino: i!, size: s!, mtimeNs: m!, ctimeNs: c!, hashedAtNs: h!, sha256: sha256 as string };
}

/** The entries of the index file; empty when it is missing or not one this engine wrote. */
async function readIndex(indexFile: string): Promise<Map<string, Entry>> {
  const text = await readFile(indexFile, 'utf8').catch(() => null);
  const parsed = text === null ? null : (JSON.parse(text) as { version?: unknown; entries?: unknown } | null);
  const entries = new Map<string, Entry>();
  if (parsed?.version !== INDEX_VERSION || typeof parsed.entries !== 'object' || parsed.entries === null)
    return entries;
  for (const [key, value] of Object.entries(parsed.entries)) {
    const entry = entryOf(key, value);
    if (entry !== null) entries.set(key, entry);
  }
  return entries;
}

/** Reads and hashes the whole file, counting its bytes. */
async function digestOf(file: string, count: (bytes: number) => void): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 })) {
    hash.update(chunk as Buffer);
    size += (chunk as Buffer).byteLength;
    count((chunk as Buffer).byteLength);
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

async function writeIndex(indexFile: string, entries: Map<string, Entry>): Promise<void> {
  const newest = [...entries].sort(([, a], [, b]) => (a.hashedAtNs > b.hashedAtNs ? -1 : 1)).slice(0, MAX_ENTRIES);
  const body = { version: INDEX_VERSION, entries: Object.fromEntries(newest.map(([key, e]) => [key, entryText(e)])) };
  await mkdir(path.dirname(indexFile), { recursive: true });
  const temp = `${indexFile}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(body));
    await rename(temp, indexFile);
  } finally {
    await rm(temp, { force: true });
  }
}

/** Opens the hash cache. */
export async function openHashCache(options: HashCacheOptions): Promise<HashCache> {
  const indexFile = options.indexFile ?? defaultHashIndex();
  const nowNs = options.nowNs ?? wallClockNs;
  const minAgeNs = BigInt(options.minAgeMs ?? 0) * NS_PER_MS;
  const known = options.trust ? await readIndex(indexFile).catch(() => new Map<string, Entry>()) : new Map();
  const fresh = new Map<string, Entry>();
  let read = 0;

  // A trusted entry for the file as it is now, or null.
  function hit(found: FileStat, granularity: bigint): Entry | null {
    const entry = known.get(keyOf(found));
    if (!entry || !sameStat(entry, found) || !isSettled(entry, granularity)) return null;
    return nowNs() - entry.hashedAtNs > minAgeNs ? entry : null;
  }

  async function hash(file: string): Promise<Hashed> {
    const before = await statOf(file);
    if (!before.regular) throw new Error(`${file} is not a regular file`);
    const granularity = await granularityOf(file);
    const cached = granularity === null ? null : hit(before, granularity);
    if (cached) return { sha256: cached.sha256, size: Number(cached.size), read: false };
    const hashedAtNs = nowNs();
    const digest = await digestOf(file, (bytes) => (read += bytes));
    const after = await statOf(file);
    const unchanged = sameStat(before, after) && BigInt(digest.size) === after.size;
    if (granularity !== null && unchanged) fresh.set(keyOf(after), { ...after, sha256: digest.sha256, hashedAtNs });
    return { ...digest, read: true };
  }

  async function save(): Promise<void> {
    if (fresh.size === 0) return;
    const merged = await readIndex(indexFile).catch(() => new Map<string, Entry>());
    for (const [key, entry] of fresh) merged.set(key, entry);
    await writeIndex(indexFile, merged);
  }

  return { hash, bytesRead: () => read, save };
}
