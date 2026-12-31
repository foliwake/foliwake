// Private folders that hold the content of one operation (pins): a combined content root, the pinned copy or links of
// a publication. Whoever makes one removes it; what a stopped process left is removed by the next one that makes a pin
// in the same place, whichever kind of pin it is.
//
// A pin in use is known by a lock of the operating system, never by its age: the file `owner` in it is held in an
// exclusive SQLite transaction (as in file-lock.ts) from before it has that name until the pin is removed. The lock
// ends with its process, whatever ended it. A folder without that file is left alone: it is about to get one, or an
// earlier version made it and may still read it.
import { access, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const OWNER = 'owner';

export type PinKind = 'combined-' | 'content-snapshot-';
const KINDS: readonly PinKind[] = ['combined-', 'content-snapshot-'];

export interface PinFolder {
  dir: string;
  remove(): Promise<void>;
}

/** The locks of this process, by pin. Kept here: a database that nobody refers to is closed, and its lock ends. */
const held = new Map<string, DatabaseSync>();

// Loaded when it is needed: importing node:sqlite warns on Node 22.
const openLock = async (file: string, readOnly: boolean): Promise<DatabaseSync> => {
  const { DatabaseSync } = await import('node:sqlite');
  return new DatabaseSync(file, { readOnly });
};

/** Marks a new pin as this process's. The file gets its name when it is locked: nobody sees it unlocked. */
async function own(dir: string): Promise<void> {
  const unnamed = path.join(dir, `${OWNER}.new`);
  const lock = await openLock(unnamed, false);
  try {
    lock.exec('BEGIN EXCLUSIVE');
    await rename(unnamed, path.join(dir, OWNER));
  } catch (error) {
    lock.close();
    throw error;
  }
  held.set(dir, lock);
}

/** Proof that the process which made the pin has ended: its lock is gone. Anything else is no proof. */
async function isAbandoned(dir: string): Promise<boolean> {
  const file = path.join(dir, OWNER);
  if (held.has(dir)) return false;
  try {
    await access(file);
    const lock = await openLock(file, true);
    try {
      lock.exec('PRAGMA busy_timeout = 0');
      lock.prepare('SELECT name FROM sqlite_master').all(); // refused while another connection holds it
      return true;
    } finally {
      lock.close();
    }
  } catch {
    return false;
  }
}

/** Removes the pins below `parent` whose process has ended. What cannot be removed now is left for the next time. */
async function removeAbandoned(parent: string): Promise<void> {
  const names = await readdir(parent).catch(() => []);
  for (const name of names.filter((one) => KINDS.some((kind) => one.startsWith(kind)))) {
    const dir = path.join(parent, name);
    if (await isAbandoned(dir)) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The pin removed, then its lock: until the last file is gone it is in use. */
async function removePin(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true });
  } finally {
    held.get(dir)?.close();
    held.delete(dir);
  }
}

/** Makes a pin below `parent`, after removing those that stopped processes left there. */
export async function createPin(parent: string, kind: PinKind): Promise<PinFolder> {
  await mkdir(parent, { recursive: true });
  await removeAbandoned(parent);
  const dir = await mkdtemp(path.join(parent, kind));
  try {
    await own(dir);
  } catch (error) {
    await removePin(dir);
    throw error;
  }
  return { dir, remove: () => removePin(dir) };
}
