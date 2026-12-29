// What of the data folder of `foliwake server` a backup holds: every folder, file and link in it, but for the caches
// that the server fills again (sites/rebuilt-caches.ts), the live side files of the databases that are copied, and the
// files of a backup or a restore itself. All of these are known by their exact place, never by a name alone: a site's
// checkout may have a folder `cache/media` or a file `release-journal` of its own. What an archive cannot keep refuses
// the backup, by name; nothing is left out in silence.
import { type Dirent, closeSync, lstatSync, openSync, readSync, readdirSync, readlinkSync } from 'node:fs';
import path from 'node:path';

import { TEMPORARY } from '../../shared/publish-file.js';
import { isRebuiltCacheFolder } from '../../sites/rebuilt-caches.js';

/** A backup, or an archive given to a restore, that cannot be used; the message is for the operator. */
export class DataBackupError extends Error {}

/** The folder of an archive (and, while a backup runs, of the data folder) with the copies of the databases. */
export const SNAPSHOTS = '.backup-snapshots';
/** A folder of copies that could not be removed is moved out of the way under a name that begins so. */
export const LEFT_SNAPSHOTS = `${SNAPSHOTS}.left-`;
export const MANIFEST = 'foliwake-backup.json';
export const FILE_LIST = 'foliwake-files.jsonl';
/** Held by the one backup or restore that runs on a data folder. */
export const BACKUP_LOCK = '.backup.lock';
/** The new and the old data while a restore swaps them (swap.ts). */
export const RESTORE = '.restore';
/** Held by whoever starts a server on the data folder, or replaces its data. */
export const START_LOCK = '.first-start.lock';
/** The mode of everything a backup writes, and of a database and a setting that a restore puts back. */
export const PRIVATE_FILE = 0o600;
export const PRIVATE_FOLDER = 0o700;

/** The files that SQLite keeps beside a database, and beside a lock, which is one. */
const SIDE_FILE = /-(wal|shm|journal)$/;

export const SQLITE_MAGIC = 'SQLite format 3\0';

/** Entries in one archive, at most: a restore holds the name of each in memory. */
export const MAX_ENTRIES = 1_000_000;

const LOCKS = [BACKUP_LOCK, START_LOCK];
/** A folder of copies that was moved out of the way (archive.ts). */
export const isLeftFolder = (name: string): boolean => /^\.backup-snapshots\.left-[0-9a-f]{8}$/.test(name);

export const isThere = (file: string): boolean => lstatSync(file, { throwIfNoEntry: false }) !== undefined;

/** Whether an entry directly in the data folder belongs to the tools that work on it, and is no data. */
export function isToolEntry(name: string): boolean {
  if (name === SNAPSHOTS || isLeftFolder(name)) return true;
  return isReserved(name) || (TEMPORARY.test(name) && LOCKS.includes(name.replace(TEMPORARY, '')));
}

/** The locks, with the files that SQLite keeps beside them, and the folder of a restore: no archive may bring them. */
export const isReserved = (name: string): boolean => name === RESTORE || LOCKS.includes(name.replace(SIDE_FILE, ''));

/** Whether a folder of the data folder is a cache the server rebuilds: `state/<site>/…`, where a server keeps them. */
export function isRebuiltCache(relative: string): boolean {
  const [state, , ...steps] = relative.split('/');
  return state === 'state' && isRebuiltCacheFolder(steps);
}

export function isSqlite(file: string): boolean {
  const fd = openSync(file, 'r');
  try {
    const head = Buffer.alloc(16);
    return readSync(fd, head, 0, 16, 0) === 16 && head.toString('latin1') === SQLITE_MAGIC;
  } finally {
    closeSync(fd);
  }
}

/** Relative paths, POSIX separators, each list sorted: parents come before their children. */
export interface DataListing {
  folders: string[];
  files: string[];
  links: string[];
}

function place(listing: DataListing, rel: string, entry: Dirent): void {
  if (entry.isFile()) listing.files.push(rel);
  else if (entry.isSymbolicLink()) listing.links.push(rel);
  else {
    throw new DataBackupError(
      `${JSON.stringify(rel)} in the data folder is a socket, a pipe or a device, which a backup cannot keep. ` +
        `Remove it. ${WITHOUT_BACKUP}.`,
    );
  }
}

/**
 * All that is in the folder. A walk with its own list of folders to visit, one push per file: no recursion and no
 * spread of a folder's files into call arguments, which overflowed the call stack for a tree of some 120 000 files.
 */
export function listData(root: string): DataListing {
  const listing: DataListing = { folders: [], files: [], links: [] };
  const pending = [''];
  for (let relative = pending.pop(); relative !== undefined; relative = pending.pop()) {
    for (const entry of readdirSync(path.join(root, relative), { withFileTypes: true })) {
      if (relative === '' && isToolEntry(entry.name)) continue;
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (!entry.isDirectory()) place(listing, rel, entry);
      else if (!isRebuiltCache(rel)) {
        listing.folders.push(rel);
        pending.push(rel);
      }
    }
  }
  for (const list of Object.values(listing) as string[][]) list.sort();
  return listing;
}

/** The listed files but the live side files of these databases: their copies hold what is in them. */
export function withoutSideFiles(files: readonly string[], databases: ReadonlySet<string>): string[] {
  return files.filter((rel) => !(SIDE_FILE.test(rel) && databases.has(rel.replace(SIDE_FILE, ''))));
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

/** Any system gives up earlier on links that lead to links: such a link leads nowhere. */
const MAX_HOPS = 40;

const stepsOf = (target: string): string[] => target.split('/').filter((step) => step !== '' && step !== '.');

/**
 * Why a link cannot be kept, or null. It is followed as the system does, through the other links (`targets`, by their
 * places), and must stay in the folder all the way. It need not lead to anything.
 */
export function linkProblem(name: string, targets: ReadonlyMap<string, string>): string | null {
  const at = name.split('/').slice(0, -1);
  const next = targets.get(name)!;
  if (path.posix.isAbsolute(next)) return 'has an absolute target';
  const left = stepsOf(next).reverse();
  for (let hops = 1; left.length > 0;) {
    const step = left.pop()!;
    if (step === '..') {
      if (at.pop() === undefined) return 'leads out of the folder';
      continue;
    }
    at.push(step);
    const target = targets.get(at.join('/'));
    if (target === undefined) continue;
    if (path.posix.isAbsolute(target)) return 'leads out of the folder';
    if (++hops > MAX_HOPS) return null;
    at.pop();
    left.push(...stepsOf(target).reverse());
  }
  return null;
}

/** How to update when no backup can be made. The guide says the same. */
export const WITHOUT_BACKUP =
  'To update without a backup, save the volume in another way and run `foliwake docker update --no-backup`';

/** Refuses the links that an archive cannot keep, by name. */
export function checkLinks(root: string, links: readonly string[]): void {
  const targets = new Map(links.map((rel) => [rel, readlinkSync(path.join(root, rel))]));
  for (const rel of links) {
    const problem = linkProblem(rel, targets);
    if (problem === null) continue;
    throw new DataBackupError(
      `The link ${JSON.stringify(rel)} in the data folder ${problem}, so a backup cannot keep it. Remove it, or put a ` +
        `relative link to a place in the folder there. ${WITHOUT_BACKUP}.`,
    );
  }
}
