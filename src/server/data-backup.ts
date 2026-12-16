// A backup of the data folder of `foliwake server` (`foliwake data backup|restore`, which `foliwake docker
// backup|restore` run in a helper container on the instance's volume). One .tar.gz of the folder:
//   - every SQLite database as a consistent copy (`VACUUM INTO`), taken while the server may run; the
//     live files and their -wal/-shm are not archived. Each database is consistent on its own;
//   - every other file as it is (the filesystem store's objects are content-addressed and never rewritten);
//   - without what is rebuilt on use: media variant caches (`cache/media/`), source acquisition caches
//     (`sources/<id>/acquisition/`) and the start lock.
// The archive holds the server's secrets (foliwake.env, the sign-in secret, stored credentials): it is
// written 0600; keep it as private as the volume. Restore unpacks and checks it beside the old data, then exchanges them.
import { execFile } from 'node:child_process';
import {
  type Dirent,
  type Stats,
  chmodSync,
  closeSync,
  createReadStream,
  existsSync,
  lchownSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

import { WORK_FOLDER, beginExchange, completeExchange, entriesOf, settleExchange } from './folder-exchange.js';

const SNAPSHOTS = '.backup-snapshots';
const MANIFEST = 'foliwake-backup.json';
/** The mode of a database, in the archive and in a restored folder. */
const PRIVATE_FILE = 0o600;
const SQLITE_MAGIC = 'SQLite format 3\0';
/** Skipped by name anywhere in the folder: the start lock and SQLite's live side files. */
const SKIPPED_NAMES = new Set(['.first-start.lock']);

export class DataBackupError extends Error {}

/** Whether a relative path is a cache the server rebuilds (not archived). */
export function isRebuiltCache(relative: string): boolean {
  const parts = relative.split('/');
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i] === 'cache' && parts[i + 1] === 'media') return true;
    if (parts[i] === 'sources' && parts[i + 2] === 'acquisition') return true;
  }
  return false;
}

const isSideFile = (name: string): boolean => /-(wal|shm|journal)$/.test(name);

function isSqlite(file: string): boolean {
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
function filesOf(root: string): string[] {
  const out: string[] = [];
  const pending = [''];
  for (let relative = pending.pop(); relative !== undefined; relative = pending.pop()) {
    for (const entry of readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (rel === SNAPSHOTS || rel === WORK_FOLDER || isRebuiltCache(`${rel}/`)) continue;
      if (entry.isDirectory()) pending.push(rel);
      else if (isArchivedFile(entry)) out.push(rel);
    }
  }
  return out.sort();
}

/** The folders below `root` (relative), parents before children: archived without recursion, for their modes. */
function foldersOf(files: readonly string[]): string[] {
  const folders = new Set<string>();
  for (const rel of files) {
    const parts = rel.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) folders.add(parts.slice(0, i).join('/'));
  }
  return [...folders].sort();
}

/**
 * Run as root (the restore helper of `docker restore`), what was unpacked into `root` belongs to the data folder's
 * own owner (the image's user), so the server can use it.
 */
function chownContents(root: string, { uid, gid }: Stats): void {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return;
  const pending = [root];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      lchownSync(full, uid, gid);
      if (entry.isDirectory()) pending.push(full);
    }
  }
}

/**
 * A consistent copy of one database (its committed state, WAL included), private to its owner. SQLite would make the
 * file with the mode of any new file, and a store refuses a database that others may read; it fills an empty one.
 */
function snapshot(source: string, target: string): void {
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  writeFileSync(target, '', { mode: PRIVATE_FILE });
  const db = new DatabaseSync(source);
  try {
    db.exec('PRAGMA busy_timeout = 30000');
    db.prepare('VACUUM INTO ?').run(target);
  } finally {
    db.close();
  }
}

/** What `tar` said, in one line; GNU tar names a full disk only after its first complaint. */
function tarProblem(said: string): string {
  const first = said.split('\n')[0];
  return /No space left on device|Wrote only/.test(said) ? `The disk is full (${first})` : `tar failed: ${first}`;
}

function tar(args: readonly string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('tar', [...args], { cwd, maxBuffer: 16 * 1024 * 1024 }, (error, _out, stderr) => {
      if (error) reject(new DataBackupError(tarProblem(String(stderr).trim() || error.message)));
      else resolve();
    });
  });
}

export interface BackupSummary {
  files: number;
  databases: number;
}

/** Writes the backup of `dataDir` to `outFile` (.tar.gz, 0600). */
export async function backupDataDir(dataDir: string, outFile: string): Promise<BackupSummary> {
  if (!existsSync(dataDir)) throw new DataBackupError(`${dataDir} does not exist.`);
  const files = filesOf(dataDir);
  const staging = path.join(dataDir, SNAPSHOTS);
  rmSync(staging, { recursive: true, force: true });
  try {
    const databases = files.filter((rel) => isSqlite(path.join(dataDir, rel)));
    for (const rel of databases) snapshot(path.join(dataDir, rel), path.join(staging, rel));
    const plain = files.filter((rel) => !databases.includes(rel));
    mkdirSync(staging, { recursive: true, mode: 0o700 }); // a folder without databases has none yet
    writeFileSync(path.join(staging, MANIFEST), `${JSON.stringify({ version: 1, databases }, null, 2)}\n`);
    const snapshots = [...databases.map((rel) => `${SNAPSHOTS}/${rel}`), `${SNAPSHOTS}/${MANIFEST}`];
    const list = [...foldersOf([...plain, ...snapshots]), ...plain, ...snapshots];
    const listFile = path.join(mkdtempSync(path.join(path.dirname(outFile), '.backup-list-')), 'files');
    try {
      writeFileSync(listFile, list.join('\0'));
      await tar(['-czf', outFile, '--no-recursion', '--null', '-T', listFile], dataDir);
    } finally {
      rmSync(path.dirname(listFile), { recursive: true, force: true });
    }
    chmodSync(outFile, 0o600);
    return { files: plain.length, databases: databases.length };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** The manifest; undefined when it is not JSON. */
function manifestOf(text: string): { databases?: unknown } | null | undefined {
  try {
    return JSON.parse(text) as { databases?: unknown } | null;
  } catch {
    return undefined;
  }
}

// Windows separates folders with a backslash too; elsewhere it is a character of a name like any other.
const FOREIGN_SEPARATOR = path.sep === '\\' ? '\\' : null;

/** The databases a manifest names: relative paths inside the folder only. */
function manifestDatabases(text: string): string[] {
  const databases = manifestOf(text)?.databases;
  const inside = (rel: unknown) =>
    typeof rel === 'string' &&
    rel !== '' &&
    !rel.startsWith('/') &&
    !rel.includes('\0') &&
    !(FOREIGN_SEPARATOR !== null && rel.includes(FOREIGN_SEPARATOR)) &&
    !rel.split('/').some((p) => p === '..' || p === '.' || p === '') &&
    rel.split('/')[0] !== SNAPSHOTS;
  if (!Array.isArray(databases) || !databases.every(inside) || new Set(databases).size !== databases.length)
    throw new DataBackupError('The backup manifest is damaged.');
  return databases as string[];
}

/** Whether every folder on the way to `rel` is a folder, not a link to one; `mayBeAbsent`: or is not there yet. */
function hasRealFolders(root: string, rel: string, { mayBeAbsent }: { mayBeAbsent: boolean }): boolean {
  let folder = root;
  for (const part of rel.split('/').slice(0, -1)) {
    folder = path.join(folder, part);
    const stats = lstatSync(folder, { throwIfNoEntry: false });
    if (stats === undefined) return mayBeAbsent;
    if (!stats.isDirectory()) return false;
  }
  return true;
}

/** Whether `file` is a database of its own: no link to one, no second name of another file. */
function isOwnDatabase(file: string): boolean {
  const stats = lstatSync(file, { throwIfNoEntry: false });
  return stats !== undefined && stats.isFile() && stats.nlink === 1 && isSqlite(file);
}

/**
 * Checks every database the manifest names before the first one is touched. An archive is a file from somewhere, the
 * restore may run as root, and changing a mode or moving a file follows links: none may lead out of the folder or to
 * another file of it.
 */
function checkSnapshots(dataDir: string, databases: readonly string[]): void {
  for (const rel of databases) {
    const staged = `${SNAPSHOTS}/${rel}`;
    const isSafe =
      hasRealFolders(dataDir, staged, { mayBeAbsent: false }) &&
      isOwnDatabase(path.join(dataDir, staged)) &&
      hasRealFolders(dataDir, rel, { mayBeAbsent: true }) &&
      lstatSync(path.join(dataDir, rel), { throwIfNoEntry: false }) === undefined;
    if (!isSafe) throw new DataBackupError(`The backup is damaged: ${JSON.stringify(rel)} is not a database of it.`);
  }
}

/** Reads the whole archive once and compares its checksum, which not every `tar` does. */
async function checkGzip(file: string): Promise<void> {
  const nowhere = new Writable({ write: (_chunk, _encoding, done) => done() });
  await pipeline(createReadStream(file), createGunzip(), nowhere).catch((error: Error) => {
    throw new DataBackupError(`${file} is damaged or not complete (${error.message}).`);
  });
}

/** Puts the copy of every database in its place and removes the manifest; the databases. */
function placeSnapshots(root: string, fromFile: string): string[] {
  const staging = path.join(root, SNAPSHOTS);
  const manifest = path.join(staging, MANIFEST);
  if (!existsSync(manifest)) throw new DataBackupError(`${fromFile} is not a Foliwake data backup (no ${MANIFEST}).`);
  const databases = manifestDatabases(readFileSync(manifest, 'utf8'));
  checkSnapshots(root, databases);
  for (const rel of databases) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true, mode: 0o700 });
    // Archives of earlier versions hold databases that everyone may read.
    chmodSync(path.join(staging, rel), PRIVATE_FILE);
    renameSync(path.join(staging, rel), path.join(root, rel));
  }
  rmSync(staging, { recursive: true, force: true });
  return databases;
}

/** Unpacks, checks and finishes the archive in `root`, beside the data it will replace. */
async function unpackInto(root: string, fromFile: string, owner: Stats): Promise<BackupSummary> {
  await checkGzip(fromFile);
  await tar(['-xzf', fromFile], root);
  const databases = placeSnapshots(root, fromFile);
  chownContents(root, owner);
  return { files: filesOf(root).length - databases.length, databases: databases.length };
}

function isInside(file: string, folder: string): boolean {
  const relative = path.relative(realpathSync(folder), realpathSync(file));
  return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
}

/**
 * Restores a backup into `dataDir`, which must be empty (or absent) unless `replace`. The archive is unpacked and
 * checked beside the old data, on the same file system, and the old data is deleted only when the new data has taken
 * its place: whatever fails before, a full disk too, changes nothing. This needs the space for both for a while.
 * It first undoes a restore that was stopped half way (folder-exchange.ts).
 */
export async function restoreDataDir(
  dataDir: string,
  fromFile: string,
  { replace = false } = {},
): Promise<BackupSummary> {
  if (!existsSync(fromFile)) throw new DataBackupError(`${fromFile} does not exist.`);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  settleExchange(dataDir);
  if (!replace && entriesOf(dataDir).length > 0) {
    throw new DataBackupError(
      `${dataDir} is not empty: restore into an empty data folder, or replace its data (--replace).`,
    );
  }
  if (isInside(fromFile, dataDir)) {
    throw new DataBackupError(`${fromFile} lies in the data it would replace: move it out of the folder first.`);
  }
  const summary = await exchangeFor(dataDir, fromFile).catch((error: unknown) => {
    settleExchange(dataDir);
    const reason = error instanceof Error ? error.message : String(error);
    throw new DataBackupError(`${reason.replace(/\.$/, '')}. Nothing in ${dataDir} was changed.`, { cause: error });
  });
  settleExchange(dataDir); // the new data is in its place: the old data goes
  return summary;
}

async function exchangeFor(dataDir: string, fromFile: string): Promise<BackupSummary> {
  const summary = await unpackInto(beginExchange(dataDir), fromFile, statSync(dataDir));
  completeExchange(dataDir);
  return summary;
}
