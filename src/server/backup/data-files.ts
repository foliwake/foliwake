// Which files of the data folder of `foliwake server` a backup holds, and which of them are databases.
// Not archived: what is rebuilt on use, SQLite's live side files, and the locks of the folder.
import { type Dirent, closeSync, openSync, readSync, readdirSync } from 'node:fs';
import path from 'node:path';

/** A backup, or an archive given to a restore, that cannot be used; the message is for the operator. */
export class DataBackupError extends Error {}

/** The folder of an archive (and, while a backup runs, of the data folder) with the copies of the databases. */
export const SNAPSHOTS = '.backup-snapshots';
export const MANIFEST = 'foliwake-backup.json';
/** Held by the one backup that runs on a data folder. */
export const BACKUP_LOCK = '.backup.lock';
/** The mode of everything a backup writes, and of a database and a setting that a restore puts back. */
export const PRIVATE_FILE = 0o600;
export const PRIVATE_FOLDER = 0o700;

export const SQLITE_MAGIC = 'SQLite format 3\0';
/** Skipped by name anywhere in the folder; SQLite's live side files are skipped by their endings. */
const SKIPPED_NAMES = new Set(['.first-start.lock', BACKUP_LOCK]);

/** Folders of a site's `cache/`: image variants, and originals of the media catalog, which the storage holds. */
const REBUILT = new Set(['media', 'originals']);

/** Whether a relative path is a cache the server rebuilds (not archived). */
export function isRebuiltCache(relative: string): boolean {
  const parts = relative.split('/');
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i] === 'cache' && REBUILT.has(parts[i + 1]!)) return true;
    if (parts[i] === 'sources' && parts[i + 2] === 'acquisition') return true;
  }
  return false;
}

const isSideFile = (name: string): boolean => /-(wal|shm|journal)$/.test(name);

export function isSqlite(file: string): boolean {
  const fd = openSync(file, 'r');
  try {
    const head = Buffer.alloc(16);
    return readSync(fd, head, 0, 16, 0) === 16 && head.toString('latin1') === SQLITE_MAGIC;
  } finally {
    closeSync(fd);
  }
}

const isArchivedFile = (entry: Dirent): boolean =>
  entry.isFile() && !SKIPPED_NAMES.has(entry.name) && !isSideFile(entry.name);

/**
 * The regular files of the folder, relative, POSIX separators, sorted. A walk with its own list of folders
 * to visit, one push per file: no recursion and no spread of a folder's files into call arguments, which
 * overflowed the call stack for a folder tree of some 120 000 files.
 */
export function filesOf(root: string): string[] {
  const out: string[] = [];
  const pending = [''];
  for (let relative = pending.pop(); relative !== undefined; relative = pending.pop()) {
    for (const entry of readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (rel === SNAPSHOTS || isRebuiltCache(`${rel}/`)) continue;
      if (entry.isDirectory()) pending.push(rel);
      else if (isArchivedFile(entry)) out.push(rel);
    }
  }
  return out.sort();
}

/** The folders above `files` (relative), parents before children: archived without recursion, for their modes. */
export function foldersOf(files: readonly string[]): string[] {
  const folders = new Set<string>();
  for (const rel of files) {
    const parts = rel.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) folders.add(parts.slice(0, i).join('/'));
  }
  return [...folders].sort();
}

// Windows separates folders with a backslash too; elsewhere it is a character of a name like any other.
const FOREIGN_SEPARATOR = path.sep === '\\' ? '\\' : null;

/** Whether `rel` names something below a folder: relative, no step up, no empty step. */
export function isInside(rel: unknown): rel is string {
  if (typeof rel !== 'string' || rel === '' || rel.includes('\0')) return false;
  if (FOREIGN_SEPARATOR !== null && rel.includes(FOREIGN_SEPARATOR)) return false;
  return !rel.split('/').some((step) => step === '' || step === '.' || step === '..');
}
