// The hash cache's index file (file-layer §8.4): one JSON file per user, entries keyed by `dev:ino`. Each entry is
// signed with an HMAC under a random key kept beside the index (created once, mode 0600): an entry this user's CLI
// did not write (edited by hand, damaged, copied from elsewhere) fails its signature and is not trusted. The index is
// a cache: losing it, or two processes racing on it, costs reads only.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** What `stat` says of a file, as the cache compares it. */
export interface FileStat {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

export interface Entry extends FileStat {
  sha256: string;
  /** When the read that hashed the file began, ns since the epoch. */
  hashedAtNs: bigint;
}

export const INDEX_VERSION = 2;
/** The most entries the index keeps (the newest); an old entry costs one read when its file comes back. */
const MAX_ENTRIES = 100_000;
const KEY_BYTES = 32;
const NUMBER = /^[0-9]+$/;
const HEX64 = /^[0-9a-f]{64}$/;

export const keyOf = (found: FileStat): string => `${found.dev}:${found.ino}`;

const fieldsOf = (entry: Entry): string =>
  `${entry.size} ${entry.mtimeNs} ${entry.ctimeNs} ${entry.hashedAtNs} ${entry.sha256}`;

const macOf = (secret: Buffer, key: string, fields: string): string =>
  createHmac('sha256', secret).update(`${key} ${fields}`).digest('hex');

const sameMac = (a: string, b: string): boolean =>
  HEX64.test(a) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

/** The signing key beside the index: read, or made once (create-only, mode 0600); null when it cannot be had. */
export async function indexSecret(indexFile: string): Promise<Buffer | null> {
  const file = path.join(path.dirname(indexFile), 'key');
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, randomBytes(KEY_BYTES), { flag: 'wx', mode: 0o600 }).catch(() => undefined);
  const secret = await readFile(file).catch(() => null);
  return secret !== null && secret.length === KEY_BYTES ? secret : null;
}

function entryOf(secret: Buffer, key: string, text: unknown): Entry | null {
  const fields = typeof text === 'string' ? text.split(' ') : [];
  if (fields.length !== 6) return null;
  const [size, mtime, ctime, hashedAt, sha256, mac] = fields as [string, string, string, string, string, string];
  const [dev, ino] = key.split(':');
  const numbers = [dev ?? '', ino ?? '', size, mtime, ctime, hashedAt];
  if (!numbers.every((value) => NUMBER.test(value)) || !HEX64.test(sha256)) return null;
  if (!sameMac(mac, macOf(secret, key, fields.slice(0, 5).join(' ')))) return null;
  const [d, i, s, m, c, h] = numbers.map(BigInt) as [bigint, bigint, bigint, bigint, bigint, bigint];
  return { dev: d, ino: i, size: s, mtimeNs: m, ctimeNs: c, hashedAtNs: h, sha256 };
}

type IndexFile = { version?: unknown; entries?: unknown };

// The parsed index file, or null when it is missing or not JSON.
async function parsedIndex(indexFile: string): Promise<IndexFile | null> {
  const text = await readFile(indexFile, 'utf8').catch(() => null);
  if (text === null) return null;
  try {
    return JSON.parse(text) as IndexFile;
  } catch {
    return null;
  }
}

/** The signed entries of the index file; empty when it is missing, damaged or of another version. */
export async function readIndex(indexFile: string, secret: Buffer): Promise<Map<string, Entry>> {
  const entries = new Map<string, Entry>();
  const parsed = await parsedIndex(indexFile);
  const listed = parsed?.version === INDEX_VERSION ? parsed.entries : null;
  if (typeof listed !== 'object' || listed === null) return entries;
  for (const [key, value] of Object.entries(listed)) {
    const entry = entryOf(secret, key, value);
    if (entry !== null) entries.set(key, entry);
  }
  return entries;
}

/** Writes the newest entries, signed, under a temporary name renamed into place. */
export async function writeIndex(indexFile: string, secret: Buffer, entries: Map<string, Entry>): Promise<void> {
  const newest = [...entries].sort(([, a], [, b]) => (a.hashedAtNs > b.hashedAtNs ? -1 : 1)).slice(0, MAX_ENTRIES);
  const signed = newest.map(([key, entry]) => {
    const fields = fieldsOf(entry);
    return [key, `${fields} ${macOf(secret, key, fields)}`];
  });
  const body = { version: INDEX_VERSION, entries: Object.fromEntries(signed) };
  await mkdir(path.dirname(indexFile), { recursive: true });
  const temp = `${indexFile}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(body), { mode: 0o600 });
    await rename(temp, indexFile);
  } finally {
    await rm(temp, { force: true });
  }
}
