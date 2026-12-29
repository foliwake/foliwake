// One backup or restore of a data folder at a time, whichever container it runs in: they share the staging folder, and the
// backup that `foliwake docker update` makes before it switches the image must not meet another one.
import { closeSync, existsSync, openSync } from 'node:fs';
import path from 'node:path';

import { FileLockBusy, withFileLock } from '../../shared/file-lock.js';
import { BACKUP_LOCK, DataBackupError, PRIVATE_FILE } from './data-files.js';
import { giveToOwnerOf } from './owner.js';

/** The lock file of a backup that ran as root must open for a later one that does not. */
function makeLockFile(dataDir: string): string {
  const file = path.join(dataDir, BACKUP_LOCK);
  // One that is there is not opened: closing it would drop a lock that this process holds on it.
  if (existsSync(file)) return file;
  closeSync(openSync(file, 'a', PRIVATE_FILE));
  giveToOwnerOf(dataDir, file);
  return file;
}

export async function withBackupLock<T>(dataDir: string, work: () => Promise<T>): Promise<T> {
  try {
    return await withFileLock(makeLockFile(dataDir), work, { waitMs: 0 });
  } catch (error) {
    if (!(error instanceof FileLockBusy)) throw error;
    throw new DataBackupError(
      'Another backup or restore of this data runs (`foliwake docker backup`, or the one that `foliwake docker update` makes ' +
        'first). Nothing was changed; run this again when it is done.',
    );
  }
}
