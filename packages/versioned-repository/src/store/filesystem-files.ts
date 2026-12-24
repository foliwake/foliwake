// The files of a filesystem store (filesystem.ts): its private root and its private database file and sidecars,
// checked by lstat (no symbolic links, one link, owned by this user, no group or other permission bits).
import {
  closeSync,
  constants,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  statSync,
  type Stats,
} from 'node:fs';

import { FilesystemStoreError } from './filesystem-schema.js';

const SIDECARS = ['-wal', '-shm', '-journal'];

const uid = (): number | null => (typeof process.getuid === 'function' ? process.getuid() : null);

/** The store root, created (0700) when absent; its real path after the checks. */
export function privateRoot(root: string): string {
  try {
    mkdirSync(root, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return checkedRoot(root);
}

/** An existing store root, never created; its real path after the checks. */
export function checkedRoot(root: string): string {
  const resolved = realpathSync(root);
  const stats = statSync(resolved);
  if (!stats.isDirectory())
    throw new FilesystemStoreError('root_not_directory', `Store root ${resolved} is not a directory`);
  if (uid() !== null && stats.uid !== uid())
    throw new FilesystemStoreError(
      'foreign_owner',
      `Store root ${resolved} is owned by uid ${stats.uid}, not by this user`,
    );
  if ((stats.mode & 0o077) !== 0) {
    throw new FilesystemStoreError(
      'root_not_private',
      `Store root ${resolved} has mode ${(stats.mode & 0o777).toString(8)}; it must be private to its owner (700)`,
    );
  }
  return resolved;
}

/** lstat of a store file that must be private; null when absent. */
export function privateFile(file: string): Stats | null {
  let stats: Stats;
  try {
    stats = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!stats.isFile())
    throw new FilesystemStoreError(
      'not_regular_file',
      `${file} is not a regular file (a symbolic link or another type)`,
    );
  // No link left: SQLite removed the file (a rollback -journal during a first open) between the lookup and
  // the stat, which APFS can report as nlink 0. Absent, like ENOENT; only extra links (nlink > 1) are refused.
  if (stats.nlink === 0) return null;
  if (uid() !== null && stats.uid !== uid())
    throw new FilesystemStoreError('foreign_owner', `${file} is owned by uid ${stats.uid}, not by this user`);
  if (stats.nlink !== 1)
    throw new FilesystemStoreError(
      'hard_linked',
      `${file} has ${stats.nlink} links; a store file must have exactly one`,
    );
  if ((stats.mode & 0o077) !== 0) {
    throw new FilesystemStoreError(
      'file_not_private',
      `${file} has mode ${(stats.mode & 0o777).toString(8)}; it must be private to its owner (600)`,
    );
  }
  return stats;
}

export function checkSidecars(database: string): void {
  for (const suffix of SIDECARS) privateFile(database + suffix);
}

/** The database file, created exclusively (0600) when absent; its lstat after the checks. */
export function privateDatabase(database: string): Stats {
  const existing = privateFile(database);
  if (existing) return existing;
  try {
    const fd = openSync(
      database,
      constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY,
      0o600,
    );
    try {
      fchmodSync(fd, 0o600); // exactly 0600 whatever the umask
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    // Another process created it first: it is an existing file and every check applies.
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stats = privateFile(database);
  if (!stats) throw new FilesystemStoreError('identity_changed', `${database} disappeared while the store was opened`);
  return stats;
}

export const sameFile = (a: Stats, b: Stats): boolean => a.dev === b.dev && a.ino === b.ino;
