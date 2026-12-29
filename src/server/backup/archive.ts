// Writes and unpacks the .tar.gz of a backup. The archive and all that is staged for it are private (0600) from
// their first byte: they hold the server's secrets.
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { DataBackupError, MANIFEST, PRIVATE_FILE, PRIVATE_FOLDER, SNAPSHOTS, foldersOf } from './data-files.js';

export interface BackupSummary {
  files: number;
  databases: number;
}

/** What goes into an archive; all paths are relative to the data folder. */
export interface ArchiveContent {
  databases: readonly string[];
  /** The other files, archived as they are. */
  plain: readonly string[];
  /** Writes a consistent copy of a database into the empty private file `target`. */
  copyDatabase(rel: string, target: string): void;
  /** Puts more files into the staging folder; their paths. */
  stage?(staging: string): string[];
  /** The manifest, when all else is staged. `staged`: the copies of the databases and what `stage` added. */
  manifest(staged: readonly string[]): object;
}

/** A consistent copy of a database (its committed state, WAL included) into the empty file `target`. */
export function vacuumInto(db: DatabaseSync, target: string): void {
  db.prepare('VACUUM INTO ?').run(target);
}

export function copyDatabaseAt(source: string, target: string): void {
  const db = new DatabaseSync(source);
  try {
    db.exec('PRAGMA busy_timeout = 30000');
    vacuumInto(db, target);
  } finally {
    db.close();
  }
}

/** An empty private file. SQLite would make it with the mode of any new file, and it fills an empty one. */
export function emptyPrivateFile(file: string): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: PRIVATE_FOLDER });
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

/** Unpacks an archive that was checked (archive-check.ts) into `dir`. */
export const unpack = (file: string, dir: string): Promise<void> => tar(['-xzf', file], dir);

/** Packs `list` (relative to `dataDir`) into `outFile`. */
async function pack(dataDir: string, outFile: string, list: readonly string[]): Promise<void> {
  const listFile = path.join(mkdtempSync(path.join(path.dirname(outFile), '.backup-list-')), 'files');
  try {
    writeFileSync(listFile, list.join('\0'));
    emptyPrivateFile(outFile);
    await tar(['-czf', outFile, '--no-recursion', '--null', '-T', listFile], dataDir);
  } finally {
    rmSync(path.dirname(listFile), { recursive: true, force: true });
  }
}

/** Writes `outFile`. The staging folder lies in the data folder while this runs. */
export async function writeArchive(dataDir: string, outFile: string, content: ArchiveContent): Promise<BackupSummary> {
  const { databases, plain } = content;
  const staging = path.join(dataDir, SNAPSHOTS);
  rmSync(staging, { recursive: true, force: true });
  try {
    mkdirSync(staging, { mode: PRIVATE_FOLDER });
    for (const rel of databases) {
      emptyPrivateFile(path.join(staging, rel));
      content.copyDatabase(rel, path.join(staging, rel));
    }
    const names = [...databases, ...(content.stage?.(staging) ?? [])];
    const staged = names.map((name) => `${SNAPSHOTS}/${name}`);
    const manifest = `${JSON.stringify(content.manifest(staged), null, 2)}\n`;
    writeFileSync(path.join(staging, MANIFEST), manifest, { mode: PRIVATE_FILE });
    const files = [...plain, ...staged, `${SNAPSHOTS}/${MANIFEST}`];
    await pack(dataDir, outFile, [...foldersOf(files), ...files]);
    return { files: plain.length, databases: databases.length };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
