// The two locks of a data folder. Both are held by the operating system for a process, whichever container it runs in,
// and end with it (src/shared/file-lock.ts).
//
// The backup lock: one backup or restore at a time. They share the staging folder, and the backup that `foliwake docker
// update` makes before it switches the image must not meet another one.
//
// The start lock: whoever changes the data as a whole. A server holds it while it prepares the folder at its start, a
// restore from its first look to the end of the swap. Engines from before the restore took it wait for it as well.
import path from 'node:path';

import { FileLockBusy, withFileLock } from '../../shared/file-lock.js';
import { publishFile } from '../../shared/publish-file.js';
import { BACKUP_LOCK, DataBackupError, START_LOCK, isThere } from './data-files.js';
import { giveToOwnerOf } from './owner.js';
import { finishSwap, isSwapDecided } from './swap.js';

/** The lock file of a process that ran as root must open for a later one that does not: it is never there otherwise. */
function lockFile(dataDir: string, name: string): string {
  const file = path.join(dataDir, name);
  // One that is there is not opened: closing it would drop a lock that this process holds on it.
  if (isThere(file)) return file;
  try {
    publishFile(file, '', { isNew: true, prepare: (temp) => giveToOwnerOf(dataDir, temp) });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; // another process made it meanwhile
  }
  return file;
}

export interface StartLockOptions {
  waitMs?: number;
  /** Called once when another process holds the lock; it may throw, to give up. */
  onWait?: () => void;
}

/** Runs `work` while this process holds the start lock. FileLockBusy: another one held it for all of `waitMs`. */
export function withStartLock<T>(dataDir: string, work: () => Promise<T>, options: StartLockOptions = {}): Promise<T> {
  return withFileLock(lockFile(dataDir, START_LOCK), work, { waitMs: 60_000, ...options });
}

async function orRefuse<T>(run: Promise<T>, message: string): Promise<T> {
  try {
    return await run;
  } catch (error) {
    throw error instanceof FileLockBusy ? new DataBackupError(message) : error;
  }
}

export function withBackupLock<T>(dataDir: string, work: () => Promise<T>): Promise<T> {
  return orRefuse(
    withFileLock(lockFile(dataDir, BACKUP_LOCK), work, { waitMs: 0 }),
    'Another backup or restore of this data runs (`foliwake docker backup`, or the one that `foliwake docker update` ' +
      'makes first). Nothing was changed; run this again when it is done.',
  );
}

/** For work that replaces the data: no server starts on it meanwhile. */
export function withoutStarts<T>(dataDir: string, work: () => Promise<T>): Promise<T> {
  return orRefuse(
    withStartLock(dataDir, work, { waitMs: 0 }),
    'A server starts on this data right now. Nothing was changed; stop the server first.',
  );
}

/** For a backup: a swap that a restore decided and did not end is finished first, and no server starts meanwhile. */
export async function finishDecidedSwap(dataDir: string): Promise<void> {
  if (isSwapDecided(dataDir)) await withoutStarts(dataDir, async () => finishSwap(dataDir));
}
