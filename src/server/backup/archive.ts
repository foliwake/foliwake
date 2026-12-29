// Writes the .tar.gz of a backup. The archive and all that is staged for it are private (0600) from their first byte:
// they hold the server's secrets.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  DataBackupError,
  type DataListing,
  LEFT_SNAPSHOTS,
  MANIFEST,
  MAX_ENTRIES,
  PRIVATE_FILE,
  PRIVATE_FOLDER,
  SNAPSHOTS,
  WITHOUT_BACKUP,
  foldersOf,
} from './data-files.js';
import { giveToOwnerOf } from './owner.js';

export interface BackupSummary {
  files: number;
  databases: number;
}

/** What goes into an archive; all paths are relative to the data folder. */
export interface ArchiveContent {
  databases: readonly string[];
  /** What is archived as it is; the files without the databases and their side files. */
  plain: DataListing;
  /** Writes a consistent copy of a database into the empty private file `target`. */
  copyDatabase(rel: string, target: string): void;
  /** Puts more into the staging folder, when the copies of the databases are there; the names, first ones first. */
  stage(staging: string): string[];
}

/** A consistent copy of a database (its committed state, WAL included) into the empty file `target`. */
export function vacuumInto(db: DatabaseSync, target: string): void {
  db.prepare('VACUUM INTO ?').run(target);
}

/** A copy through a connection of its own, which cannot write to the database. */
export function copyDatabaseAt(source: string, target: string): void {
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 30000');
    vacuumInto(db, target);
  } finally {
    db.close();
  }
}

/** An empty private file. SQLite would make it with the mode of any new file, and it fills an empty one. */
export function emptyPrivateFile(file: string): void {
  writeFileSync(file, '', { mode: PRIVATE_FILE });
  chmodSync(file, PRIVATE_FILE); // one that was there keeps its mode
}

// The tar of macOS adds a file `._<name>` for a file's extended attributes, unless this is set.
const TAR_ENV = { COPYFILE_DISABLE: '1' };

function tar(args: readonly string[], cwd: string): Promise<void> {
  const env = { ...process.env, ...TAR_ENV };
  return new Promise((resolve, reject) => {
    execFile('tar', [...args], { cwd, env, maxBuffer: 16 * 1024 * 1024 }, (error, _out, stderr) => {
      if (error) reject(new DataBackupError(`tar failed: ${String(stderr).trim().split('\n')[0] || error.message}`));
      else resolve();
    });
  });
}

/** Packs `list` (relative to `dataDir`) into `outFile`. */
async function pack(dataDir: string, outFile: string, list: readonly string[]): Promise<void> {
  if (list.length > MAX_ENTRIES) {
    throw new DataBackupError(
      `The data has more than ${MAX_ENTRIES} files and folders, which no restore would take. ${WITHOUT_BACKUP}.`,
    );
  }
  const listFile = path.join(mkdtempSync(path.join(path.dirname(outFile), '.backup-list-')), 'files');
  try {
    writeFileSync(listFile, list.join('\0'));
    emptyPrivateFile(outFile);
    await tar(['-czf', outFile, '--no-recursion', '--null', '-T', listFile], dataDir);
  } finally {
    rmSync(path.dirname(listFile), { recursive: true, force: true });
  }
}

/** Folders of the staging area belong to the owner of the data folder from the start, whoever makes the backup. */
export function stagingFolder(staging: string, folder: string): void {
  if (mkdirSync(folder, { recursive: true, mode: PRIVATE_FOLDER }) === undefined) return;
  for (let at = folder; at.startsWith(staging); at = path.dirname(at)) giveToOwnerOf(path.dirname(staging), at);
}

/**
 * Removes what a backup that was killed left behind. One that another user made may refuse that: it is moved out of the
 * way, and the next backup of its owner removes it.
 */
function clearStaging(dataDir: string): void {
  const staging = path.join(dataDir, SNAPSHOTS);
  try {
    rmSync(staging, { recursive: true, force: true });
  } catch {
    renameSync(staging, path.join(dataDir, `${LEFT_SNAPSHOTS}${randomBytes(4).toString('hex')}`));
  }
  const left = readdirSync(dataDir).filter((name) => name.startsWith(LEFT_SNAPSHOTS));
  for (const name of left) {
    try {
      rmSync(path.join(dataDir, name), { recursive: true, force: true });
    } catch {
      // Still of another user; it is no data, and never archived.
    }
  }
}

/** Writes `outFile`. The staging folder lies in the data folder while this runs. */
export async function writeArchive(dataDir: string, outFile: string, content: ArchiveContent): Promise<BackupSummary> {
  const { databases, plain } = content;
  const staging = path.join(dataDir, SNAPSHOTS);
  clearStaging(dataDir);
  try {
    stagingFolder(staging, staging);
    for (const rel of databases) {
      const target = path.join(staging, rel);
      stagingFolder(staging, path.dirname(target));
      emptyPrivateFile(target);
      content.copyDatabase(rel, target);
    }
    // The manifest comes first: a restore then knows the size of the data before it writes any of it.
    const [manifest, ...staged] = content.stage(staging).map((name) => `${SNAPSHOTS}/${name}`);
    const copies = databases.map((rel) => `${SNAPSHOTS}/${rel}`);
    const about = [manifest!, ...staged];
    const folders = [...plain.folders, ...foldersOf([...copies, ...about])];
    await pack(dataDir, outFile, [...folders, ...about, ...plain.files, ...plain.links, ...copies]);
    return { files: plain.files.length, databases: databases.length };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Writes the manifest into the staging folder; its name there. */
export function stageManifest(staging: string, manifest: object): string {
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(path.join(staging, MANIFEST), text, { mode: PRIVATE_FILE });
  return MANIFEST;
}
