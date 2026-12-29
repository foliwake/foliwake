// A backup of the data folder of `foliwake server` (`foliwake data backup|restore`, which `foliwake docker
// backup|restore` run in a helper container on the instance's volume). One .tar.gz of the folder:
//   - every SQLite database as a consistent copy (`VACUUM INTO`), taken while the server may run; the
//     live files and their -wal/-shm are not archived. Each database is consistent on its own;
//   - every other file as it is (the filesystem store's objects are content-addressed and never rewritten);
//   - without what is rebuilt on use: media variant caches (`cache/media/`), originals of the media catalog
//     kept beside them (`cache/originals/`), source acquisition caches (`sources/<id>/acquisition/`) and the locks.
// The archive holds the server's secrets (foliwake.env, the sign-in secret, stored credentials): it is
// written 0600; keep it as private as the volume. Restore puts it into an empty folder only (backup/restore.ts).
// With `--instance` the archive also holds the instance's settings, and is one moment of the whole server
// (backup/instance-backup.ts).
import { existsSync } from 'node:fs';
import path from 'node:path';

import { type BackupSummary, copyDatabaseAt, writeArchive } from './backup/archive.js';
import { withBackupLock } from './backup/backup-lock.js';
import { DataBackupError, filesOf, isSqlite } from './backup/data-files.js';

export type { BackupSummary } from './backup/archive.js';
export { DataBackupError, isRebuiltCache } from './backup/data-files.js';
export { type InstanceBackupSummary, backupInstance } from './backup/instance-backup.js';
export { restoreDataDir } from './backup/restore.js';

/** Whether a listed file of a code checkout's Git objects is gone: the server cleaned that checkout meanwhile. */
const isCheckoutCleaned = (dataDir: string, files: readonly string[]): boolean =>
  files.some((rel) => rel.includes('/.git/objects/') && !existsSync(path.join(dataDir, rel)));

function archive(dataDir: string, outFile: string, files: readonly string[]): Promise<BackupSummary> {
  const databases = files.filter((rel) => isSqlite(path.join(dataDir, rel)));
  const isDatabase = new Set(databases);
  return writeArchive(dataDir, outFile, {
    databases,
    plain: files.filter((rel) => !isDatabase.has(rel)),
    copyDatabase: (rel, target) => copyDatabaseAt(path.join(dataDir, rel), target),
    manifest: () => ({ version: 1, databases }),
  });
}

/** Writes the backup of `dataDir` to `outFile` (.tar.gz, 0600); once more when a checkout was cleaned meanwhile. */
export async function backupDataDir(dataDir: string, outFile: string): Promise<BackupSummary> {
  if (!existsSync(dataDir)) throw new DataBackupError(`${dataDir} does not exist.`);
  return withBackupLock(dataDir, async () => {
    const files = filesOf(dataDir);
    try {
      return await archive(dataDir, outFile, files);
    } catch (error) {
      if (!isCheckoutCleaned(dataDir, files)) throw error;
      return archive(dataDir, outFile, filesOf(dataDir));
    }
  });
}
