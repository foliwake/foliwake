// Private folders that hold the content of one operation (pins): a combined content root, the pinned copy or links of
// a publication. Whoever makes one removes it.
//
// Two places, two rules. A pin in the site's own state (`<state>/tmp`, createPin) is also removed by the next process
// that makes one there, when the process that made it has stopped: nobody but Foliwake writes in that folder. A folder
// in the system's folder for temporary files (createOwnFolder) is only ever removed by its maker: that folder is shared
// with other programs and, on Linux, other users, so nothing in it is looked at, let alone removed.
//
// A pin in use is known by a lock of the operating system, never by its age: the file `<pin>.owner` beside it is held
// in an exclusive SQLite transaction (as in file-lock.ts) from before it has that name until the pin is removed. The
// lock ends with its process, whatever ended it. A folder without that file is left alone: it is about to get one, or
// an earlier version made it and may still read it.
import { access, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { forgetMounts } from './mounts.js';

const OWNER = '.owner';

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
  const unnamed = `${dir}${OWNER}.new`;
  const lock = await openLock(unnamed, false);
  try {
    lock.exec('PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE'); // no journal file beside it
    await rename(unnamed, `${dir}${OWNER}`);
  } catch (error) {
    lock.close();
    await rm(unnamed, { force: true });
    throw error;
  }
  held.set(dir, lock);
}

/** Proof that the process which locked the file has ended: its lock is gone. Anything else is no proof. */
async function isUnlocked(file: string): Promise<boolean> {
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

/** The pin that an entry of the folder of pins is the owner file of; null for every other entry. */
function pinOfOwner(name: string): string | null {
  const isOwner = name.endsWith(OWNER) && KINDS.some((kind) => name.startsWith(kind));
  return isOwner ? name.slice(0, -OWNER.length) : null;
}

/** Removes the pins below `parent` whose process has ended. What cannot be removed now is left for the next time. */
async function removeAbandoned(parent: string): Promise<void> {
  for (const name of await readdir(parent).catch(() => [])) {
    const pin = pinOfOwner(name);
    if (pin === null || held.has(path.join(parent, pin))) continue;
    if (!(await isUnlocked(path.join(parent, name)))) continue;
    await rm(path.join(parent, pin), { recursive: true, force: true })
      .then(() => rm(path.join(parent, name), { force: true }))
      .catch(() => undefined);
  }
}

/**
 * The pin removed, then its owner file, then the lock: until the last file is gone it is in use. A mount in it
 * (mounts.ts) goes as the link it is: the removal follows no link, so the folder behind it stays.
 */
async function removePin(dir: string): Promise<void> {
  try {
    forgetMounts(dir);
    await rm(dir, { recursive: true, force: true });
    await rm(`${dir}${OWNER}`, { force: true });
  } finally {
    held.get(dir)?.close();
    held.delete(dir);
  }
}

/**
 * Makes a pin below `parent`, after removing those that stopped processes left there. `parent` is a folder that only
 * Foliwake writes in (`<state>/tmp`): what is removed there is found by name.
 */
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

/**
 * A folder of this operation alone in the system's folder for temporary files, for an operation without a state
 * folder. Its maker removes it; what a stopped process left there is the system's to clean.
 */
export async function createOwnFolder(kind: PinKind): Promise<PinFolder> {
  const dir = await mkdtemp(path.join(os.tmpdir(), kind));
  return { dir, remove: () => rm(dir, { recursive: true, force: true }) };
}
