// Puts an archive back: the data into a data folder, and an instance's settings into a folder of their own. The archive
// is read once and unpacked beside the present data (archive-reader.ts), its databases are opened and checked, and only
// then does it take the place of that data (swap.ts). Whatever fails or stops a restore, either the old or the new data
// is there, whole. It never starts a server.
import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { readArchive } from './archive-reader.js';
import type { BackupSummary } from './archive.js';
import { withBackupLock } from './backup-lock.js';
import { DataBackupError, PRIVATE_FILE, PRIVATE_FOLDER, SNAPSHOTS, listData } from './data-files.js';
import { INCLUDED, INSTANCE, type ReadInstanceManifest } from './manifest.js';
import { giveToOwnerOf } from './owner.js';
import { PrivateCopies, isSameFile } from './private-copy.js';
import { dataEntries, newDataFolder, settleRestore, swapIn } from './swap.js';

export interface RestoreOptions {
  /** Takes the place of what the data folder holds. Not together with `settingsDir`. */
  replace?: boolean;
  /** Where the instance's settings go: `.env`, `compose.yaml` and `include/`, none of which may be there. */
  settingsDir?: string | null;
}

export interface RestoreSummary extends BackupSummary {
  /** The manifest of an instance's archive; null for one of the data alone. */
  instance: ReadInstanceManifest | null;
}

/** Whether SQLite can read the whole database. */
function isIntact(file: string): boolean {
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare('PRAGMA quick_check(1)').get()?.quick_check === 'ok';
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/** Moves the copies of the databases to their places in the unpacked data. The reader found these places free. */
function placeDatabases(fresh: string, databases: readonly string[]): void {
  for (const rel of databases) {
    const [copy, target] = [path.join(fresh, SNAPSHOTS, rel), path.join(fresh, rel)];
    if (!isIntact(copy)) {
      throw new DataBackupError(`The backup is damaged: the database ${JSON.stringify(rel)} cannot be read.`);
    }
    // Archives of earlier versions hold databases that everyone may read.
    chmodSync(copy, PRIVATE_FILE);
    mkdirSync(path.dirname(target), { recursive: true, mode: PRIVATE_FOLDER });
    renameSync(copy, target);
  }
}

/** The settings of an archive, which must have them when they are asked for. */
function instanceOf(manifest: Awaited<ReturnType<typeof readArchive>>, wantsSettings: boolean) {
  if (manifest.version === 2) return manifest;
  if (!wantsSettings) return null;
  throw new DataBackupError(
    'This archive holds the data alone, no settings (`data backup` without --instance made it): restore it without ' +
      '--settings, into an instance that has its settings.',
  );
}

function placeSettings(fresh: string, settingsDir: string, { settingsNames }: ReadInstanceManifest): PrivateCopies {
  const from = path.join(fresh, SNAPSHOTS, INSTANCE);
  const names = settingsNames.map((name) => path.relative(INSTANCE, name));
  const isFolder = (name: string) => statSync(path.join(settingsDir, name)).isDirectory();
  const isTaken = (name: string) => {
    if (!existsSync(path.join(settingsDir, name))) return false;
    return name === INCLUDED ? !isFolder(name) : !isSameFile(path.join(from, name), path.join(settingsDir, name));
  };
  const taken = [INCLUDED, ...names].find(isTaken);
  if (taken !== undefined) throw settingsExist(path.join(settingsDir, taken));
  const copies = new PrivateCopies(settingsDir);
  try {
    for (const name of names) copies.add(path.join(from, name), name);
    return copies;
  } catch (error) {
    copies.undo();
    throw error;
  }
}

const settingsExist = (file: string): DataBackupError =>
  new DataBackupError(`${file} exists already, with other content: settings are never written over others.`);

/** Refuses what no archive could be restored over, before the archive is read. */
function checkPlaces(dataDir: string, fromFile: string, { replace }: RestoreOptions): void {
  const relative = path.relative(realpathSync(dataDir), realpathSync(fromFile));
  if (relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative)) {
    throw new DataBackupError(`${fromFile} lies in the data folder that is to be restored: move it out of it first.`);
  }
  if (!replace && dataEntries(dataDir).length > 0) {
    throw new DataBackupError(
      `${dataDir} is not empty: restore into an empty data folder, or replace its data (--replace).`,
    );
  }
}

async function restoreInto(dataDir: string, fromFile: string, options: RestoreOptions): Promise<RestoreSummary> {
  const { settingsDir = null } = options;
  settleRestore(dataDir);
  checkPlaces(dataDir, fromFile, options);
  const fresh = newDataFolder(dataDir);
  let settings: PrivateCopies | null = null;
  let isSwapping = false;
  try {
    const manifest = await readArchive(fromFile, fresh);
    const instance = instanceOf(manifest, settingsDir !== null);
    placeDatabases(fresh, manifest.databases);
    if (instance && settingsDir !== null) settings = placeSettings(fresh, settingsDir, instance);
    rmSync(path.join(fresh, SNAPSHOTS), { recursive: true, force: true });
    const files = listData(fresh).files.length - manifest.databases.length;
    giveToOwnerOf(dataDir, fresh);
    chmodSync(dataDir, PRIVATE_FOLDER);
    isSwapping = true;
    swapIn(dataDir);
    return { files, databases: manifest.databases.length, instance };
  } catch (error) {
    if (!isSwapping) settings?.undo();
    // Finishes a swap that was decided; before that, only the unpacked data goes.
    settleRestore(dataDir);
    throw error;
  }
}

/**
 * Restores a backup into `dataDir`, which must be empty (or absent); `replace` puts it in place of what is there. The
 * present data stays until the new data is complete, so both must fit on the disk for a moment.
 */
export async function restoreDataDir(
  dataDir: string,
  fromFile: string,
  options: RestoreOptions = {},
): Promise<RestoreSummary> {
  if (!existsSync(fromFile)) throw new DataBackupError(`${fromFile} does not exist.`);
  if (options.replace && options.settingsDir) {
    throw new DataBackupError('An instance is restored into an empty folder only.');
  }
  mkdirSync(dataDir, { recursive: true, mode: PRIVATE_FOLDER });
  return withBackupLock(dataDir, () => restoreInto(dataDir, fromFile, options));
}
