// A backup of the data folder of `foliwake server` (`foliwake data backup|restore`, which `foliwake docker
// backup|restore` run in a helper container on the instance's volume). One .tar.gz of the folder:
//   - every SQLite database as a consistent copy (`VACUUM INTO`), taken while the server may run; the
//     live files and their -wal/-shm are not archived. Each database is consistent on its own;
//   - every other file as it is (the filesystem store's objects are content-addressed and never rewritten);
//   - relative links that stay inside the folder; anything else that is no file refuses the backup, by name;
//   - without the caches that the server fills again (src/sites/rebuilt-caches.ts) and the locks.
// The archive holds the server's secrets (foliwake.env, the sign-in secret, stored credentials): it is
// written 0600; keep it as private as the volume. Restore puts it into an empty folder only (backup/restore.ts).
// With `--instance` the archive also holds the instance's settings, and is one moment of the whole server
// (backup/instance-backup.ts).
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';

import { type BackupSummary, copyDatabaseAt, stageManifest, writeArchive } from './backup/archive.js';
import { readArchive } from './backup/archive-reader.js';
import { finishDecidedSwap, withBackupLock } from './backup/data-locks.js';
import {
  DataBackupError,
  type DataListing,
  checkLinks,
  isSqlite,
  listData,
  withoutSideFiles,
} from './backup/data-files.js';

export type { BackupSummary } from './backup/archive.js';
export { DataBackupError, isRebuiltCache } from './backup/data-files.js';
export { type InstanceBackupSummary, backupInstance } from './backup/instance-backup.js';
export { restoreDataDir } from './backup/restore.js';

/** Whether a listed file of a code checkout's Git objects is gone: the server cleaned that checkout meanwhile. */
const isCheckoutCleaned = (dataDir: string, { files }: DataListing): boolean =>
  files.some((rel) => rel.includes('/.git/objects/') && !existsSync(path.join(dataDir, rel)));

/** A backup is good when a restore would take it. */
async function assertRestorable(outFile: string): Promise<void> {
  try {
    await readArchive(outFile);
  } catch (error) {
    rmSync(outFile, { force: true });
    throw error;
  }
}

async function archive(dataDir: string, outFile: string, listing: DataListing): Promise<BackupSummary> {
  checkLinks(dataDir, listing.links);
  const databases = listing.files.filter((rel) => isSqlite(path.join(dataDir, rel)));
  const known = new Set(databases);
  const files = withoutSideFiles(listing.files, known).filter((rel) => !known.has(rel));
  const summary = await writeArchive(dataDir, outFile, {
    databases,
    plain: { ...listing, files },
    copyDatabase: (rel, target) => copyDatabaseAt(path.join(dataDir, rel), target),
    stage: (staging) => [stageManifest(staging, { version: 1, databases })],
  });
  await assertRestorable(outFile);
  return summary;
}

/** Writes the backup of `dataDir` to `outFile` (.tar.gz, 0600); once more when a checkout was cleaned meanwhile. */
export async function backupDataDir(dataDir: string, outFile: string): Promise<BackupSummary> {
  if (!existsSync(dataDir)) throw new DataBackupError(`${dataDir} does not exist.`);
  return withBackupLock(dataDir, async () => {
    await finishDecidedSwap(dataDir);
    const listing = listData(dataDir);
    try {
      return await archive(dataDir, outFile, listing);
    } catch (error) {
      if (!isCheckoutCleaned(dataDir, listing)) throw error;
      return archive(dataDir, outFile, listData(dataDir));
    }
  });
}
