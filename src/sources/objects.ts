// Copy-on-write local snapshots (F2): the bytes of every snapshot file live ONCE in a content-addressed
// object store of the site's state directory, `objects/sha256/<xx>/<hex>` (read-only, 0444), and a
// snapshot's `files/` tree is hard links to them. A new snapshot is its base plus what changed: a kept file
// is one link() (no bytes copied, no hash again), and a pin of the content links instead of copying.
// Reflinks (copy-tree.ts, COPYFILE_FICLONE) do this on APFS/btrfs/XFS only; ext4, the usual Docker
// volume, copies every byte. Links need one file system: across file systems (EXDEV) or where links are
// refused, the file is copied as before, and nothing is trusted that was not hashed.
//
// Nothing may write into a linked file in place: every writer of a snapshot or pin replaces the name
// (unlink, then write), see replaceLinked(). 0444 stops other processes; root ignores it, so this rule is
// what keeps an object unchanged.
import { chmod, link, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

import type { Digest } from '../shared/canonical.js';

export { linkOrCopy, linkTree } from '../shared/copy-tree.js';

const HEX = /^sha256:([0-9a-f]{64})$/;
const READ_ONLY = 0o444;
const BATCH = 16;

const codeOf = (error: unknown): unknown => (error as { code?: unknown }).code;
/** Errors after which a link is replaced by a copy (another file system, links refused). */
const NO_LINK = new Set(['EXDEV', 'EPERM', 'EMLINK', 'ENOTSUP', 'EOPNOTSUPP', 'EACCES']);

/** Where the bytes of `digest` live (null: not a sha256 digest). */
export function objectPath(stateDir: string, digest: Digest): string | null {
  const hex = HEX.exec(digest)?.[1];
  return hex ? path.join(stateDir, 'objects', 'sha256', hex.slice(0, 2), hex) : null;
}

/** Writes `bytes` at `absolute` as a new file: a link there (to an object) is replaced, never written through. */
export async function replaceLinked(absolute: string, bytes: Uint8Array): Promise<void> {
  await rm(absolute, { force: true });
  await writeFile(absolute, bytes, { flag: 'wx' });
}

/** Whether `absolute` is the object of `digest` itself (same inode): its bytes were hashed when it was stored. */
export async function isObject(stateDir: string, absolute: string, digest: Digest): Promise<boolean> {
  const object = objectPath(stateDir, digest);
  if (object === null) return false;
  const [a, b] = await Promise.all([stat(absolute).catch(() => null), stat(object).catch(() => null)]);
  return a !== null && b !== null && a.ino === b.ino && a.dev === b.dev;
}

/**
 * Makes the file at `absolute` (whose bytes hash to `digest`, checked by the caller) a link of its object:
 * a new object takes this file's inode (made read-only), an existing one replaces the file. Where links are
 * impossible the file stays as it is.
 */
export async function internFile(stateDir: string, absolute: string, digest: Digest): Promise<void> {
  const object = objectPath(stateDir, digest);
  if (object === null || (await isObject(stateDir, absolute, digest))) return;
  await mkdir(path.dirname(object), { recursive: true });
  try {
    await link(absolute, object);
    await chmod(object, READ_ONLY);
    return;
  } catch (error) {
    const code = codeOf(error);
    if (NO_LINK.has(code as string)) return;
    if (code !== 'EEXIST') throw error;
  }
  // The object exists (another snapshot stored these bytes): this name becomes a link of it.
  const temp = `${absolute}.${randomBytes(6).toString('hex')}.link`;
  try {
    await link(object, temp);
    await rename(temp, absolute);
  } catch (error) {
    await rm(temp, { force: true });
    if (!NO_LINK.has(codeOf(error) as string)) throw error;
  }
}

/** How old a leftover of `tmp/` may get before the next user removes it (a crashed operation's pin). */
const STALE_TEMP_MS = 24 * 60 * 60 * 1000;

/**
 * `<stateDir>/tmp`: private directories of content pins on the file system of the snapshots, so a pin can
 * link instead of copy. Leftovers older than a day (a crashed process) are removed here.
 */
export async function stateTemp(stateDir: string, now = Date.now()): Promise<string> {
  const dir = path.join(stateDir, 'tmp');
  await mkdir(dir, { recursive: true });
  for (const name of await readdir(dir)) {
    const at = await stat(path.join(dir, name)).then((s) => s.mtimeMs, () => now);
    if (now - at > STALE_TEMP_MS) await rm(path.join(dir, name), { recursive: true, force: true });
  }
  return dir;
}

/** Interns every file of a snapshot's `files/` tree (`files`: snapshot path → digest, from its manifest). */
export async function internTree(stateDir: string, filesDir: string, files: Readonly<Record<string, Digest>>): Promise<void> {
  const entries = Object.entries(files);
  for (let i = 0; i < entries.length; i += BATCH) {
    await Promise.all(entries.slice(i, i + BATCH).map(([file, digest]) => internFile(stateDir, path.join(filesDir, ...file.split('/')), digest)));
  }
}
