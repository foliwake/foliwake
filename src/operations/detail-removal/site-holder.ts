// Who has a site when a removal wants it, in words for whoever waits: a command, a change of the configuration, or a
// process on another computer, of which nobody here can tell whether it is gone.
import os from 'node:os';
import type { DatabaseSync } from 'node:sqlite';

import { FileLockBusy } from '../../shared/file-lock.js';
import { isBusy } from '../../shared/sqlite-wal.js';
import { type LeaseHolder, StateLockedError, readStateLock } from '../../shared/state-lock.js';

/** The lock of a process of another host name, as a restored backup can have it: nobody here can tell if it lives. */
const isForeign = ({ host }: LeaseHolder): boolean => host !== os.hostname();
export const isForeignLock = (error: unknown): boolean => error instanceof StateLockedError && isForeign(error.holder);

const holderText = ({ command, pid, host, acquired_at: since }: LeaseHolder): string =>
  `${command ?? 'another command'} works on it since ${since}, process ${pid} on ${host}`;

/** Who holds the site from another host name, in words; null: nobody. It only reads. */
export function foreignHolder(db: DatabaseSync): string | null {
  const holder = readStateLock(db);
  return holder !== null && isForeign(holder) ? `the site is busy: ${holderText(holder)}` : null;
}

/** Who keeps the site busy, when that is what `error` says; else null. */
export function holderOf(error: unknown): string | null {
  if (error instanceof StateLockedError) return holderText(error.holder);
  if (error instanceof FileLockBusy) return 'its configuration is being changed';
  return isBusy(error) ? 'another process writes to its database' : null;
}
