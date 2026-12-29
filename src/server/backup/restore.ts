// Puts an archive back: the data into a data folder, and an instance's settings into a folder of their own. The whole
// archive is checked first (archive-check.ts); until then, and when it is refused, nothing is changed. A restore that
// fails later takes away what it has put there. It never starts a server.
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lchownSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import path from 'node:path';

import { checkArchive } from './archive-check.js';
import { type BackupSummary, unpack } from './archive.js';
import { DataBackupError, PRIVATE_FILE, PRIVATE_FOLDER, SNAPSHOTS, filesOf, isSqlite } from './data-files.js';
import { INCLUDED, INSTANCE, type InstanceManifest, type Manifest, SETTINGS_FILES } from './manifest.js';

export interface RestoreOptions {
  /** Deletes what the data folder holds first. Not together with `settingsDir`. */
  replace?: boolean;
  /** Where the instance's settings go: `.env`, `compose.yaml` and `include/`, none of which may be there. */
  settingsDir?: string | null;
}

export interface RestoreSummary extends BackupSummary {
  /** The manifest of an instance's archive; null for one of the data alone. */
  instance: InstanceManifest | null;
}

const isRoot = (): boolean => typeof process.getuid === 'function' && process.getuid() === 0;

/** Gives `root` and all below it to the owner of `like`. Run as root, a restore would leave files of root. */
function giveToOwnerOf(like: string, root: string): void {
  if (!isRoot()) return;
  const { uid, gid } = statSync(like);
  lchownSync(root, uid, gid);
  if (!lstatSync(root).isDirectory()) return;
  const pending = [root];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      lchownSync(full, uid, gid);
      if (entry.isDirectory()) pending.push(full);
    }
  }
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
 * The check of the archive again, on what lies in the folder now, before the first database is touched: changing a mode
 * or moving a file follows links, and none may lead out of the folder or to another file of it.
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

function placeDatabases(dataDir: string, databases: readonly string[]): void {
  const staging = path.join(dataDir, SNAPSHOTS);
  checkSnapshots(dataDir, databases);
  for (const rel of databases) {
    mkdirSync(path.dirname(path.join(dataDir, rel)), { recursive: true, mode: PRIVATE_FOLDER });
    // Archives of earlier versions hold databases that everyone may read.
    chmodSync(path.join(staging, rel), PRIVATE_FILE);
    renameSync(path.join(staging, rel), path.join(dataDir, rel));
  }
}

/** Deletes what the folder holds (the folder itself stays: it may be a volume's mount point). */
function emptyFolder(dir: string, keep: string): void {
  for (const name of readdirSync(dir)) {
    if (path.join(dir, name) !== keep) rmSync(path.join(dir, name), { recursive: true, force: true });
  }
}

const SETTINGS_PLACES = [...SETTINGS_FILES, INCLUDED];

function checkSettingsPlaces(settingsDir: string): void {
  const taken = SETTINGS_PLACES.find((name) => lstatSync(path.join(settingsDir, name), { throwIfNoEntry: false }));
  if (taken === undefined) return;
  throw new DataBackupError(`${path.join(settingsDir, taken)} exists already: settings are never written over others.`);
}

const settingsNames = (manifest: InstanceManifest): string[] => [
  ...SETTINGS_FILES,
  ...manifest.include.map(({ name }) => `${INCLUDED}/${name}`),
];

/**
 * Copies the settings out of the unpacked archive: private files, whatever mode the archive gives them. A copy that
 * fails takes the ones before it away again.
 */
function placeSettings(dataDir: string, settingsDir: string, manifest: InstanceManifest): void {
  const placed: string[] = [];
  mkdirSync(settingsDir, { recursive: true, mode: PRIVATE_FOLDER });
  try {
    for (const name of settingsNames(manifest)) {
      const target = path.join(settingsDir, name);
      mkdirSync(path.dirname(target), { recursive: true, mode: PRIVATE_FOLDER });
      const source = path.join(dataDir, SNAPSHOTS, INSTANCE, name);
      chmodSync(source, PRIVATE_FILE); // a copy begins with the mode of its source
      copyFileSync(source, target, constants.COPYFILE_EXCL);
      placed.push(target);
    }
  } catch (error) {
    for (const target of placed) rmSync(target, { force: true });
    throw error;
  }
  for (const name of SETTINGS_PLACES) {
    if (existsSync(path.join(settingsDir, name))) giveToOwnerOf(settingsDir, path.join(settingsDir, name));
  }
}

/** The settings of an archive, which must have them when they are asked for. */
function instanceOf(manifest: Manifest, wantsSettings: boolean): InstanceManifest | null {
  if (manifest.version === 2) {
    const has = (name: string) => Object.hasOwn(manifest.files, `${SNAPSHOTS}/${INSTANCE}/${name}`);
    if (!settingsNames(manifest).every(has))
      throw new DataBackupError('The backup is damaged: settings that it names are missing.');
    return manifest;
  }
  if (!wantsSettings) return null;
  throw new DataBackupError(
    'This archive holds the data alone, no settings (`data backup` without --instance made it): restore it without ' +
      '--settings, into an instance that has its settings.',
  );
}

function checkDataFolder(dataDir: string, replace: boolean): void {
  if (replace || readdirSync(dataDir).length === 0) return;
  throw new DataBackupError(
    `${dataDir} is not empty: restore into an empty data folder, or replace its data (--replace).`,
  );
}

/**
 * Restores a backup into `dataDir`, which must be empty (or absent); `replace` deletes what it holds first.
 * `fromFile` may lie inside it only when it is replaced.
 */
export async function restoreDataDir(
  dataDir: string,
  fromFile: string,
  { replace = false, settingsDir = null }: RestoreOptions = {},
): Promise<RestoreSummary> {
  if (!existsSync(fromFile)) throw new DataBackupError(`${fromFile} does not exist.`);
  if (replace && settingsDir !== null) throw new DataBackupError('An instance is restored into an empty folder only.');
  mkdirSync(dataDir, { recursive: true, mode: PRIVATE_FOLDER });
  checkDataFolder(dataDir, replace);
  if (settingsDir !== null) checkSettingsPlaces(settingsDir);
  const manifest = await checkArchive(fromFile);
  const instance = instanceOf(manifest, settingsDir !== null);

  const keep = path.resolve(fromFile);
  if (replace) emptyFolder(dataDir, keep);
  chmodSync(dataDir, PRIVATE_FOLDER); // closed before the first secret is in it: a folder that was there keeps its mode
  try {
    await unpack(fromFile, dataDir);
    placeDatabases(dataDir, manifest.databases);
    if (instance && settingsDir !== null) placeSettings(dataDir, settingsDir, instance);
  } catch (error) {
    emptyFolder(dataDir, keep);
    throw error;
  }
  rmSync(path.join(dataDir, SNAPSHOTS), { recursive: true, force: true });
  chmodSync(dataDir, PRIVATE_FOLDER);
  giveToOwnerOf(dataDir, dataDir);
  const { length: databases } = manifest.databases;
  return { files: filesOf(dataDir).length - databases, databases, instance };
}
