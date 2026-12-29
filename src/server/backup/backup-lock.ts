// One backup of a data folder at a time, whichever container it runs in: they share the staging folder, and the
// backup that `foliwake docker update` makes before it switches the image must not meet another one.
import path from 'node:path';

import { FileLockBusy, withFileLock } from '../../shared/file-lock.js';
import { BACKUP_LOCK, DataBackupError } from './data-files.js';

export async function withBackupLock<T>(dataDir: string, work: () => Promise<T>): Promise<T> {
  try {
    return await withFileLock(path.join(dataDir, BACKUP_LOCK), work, { waitMs: 0 });
  } catch (error) {
    if (!(error instanceof FileLockBusy)) throw error;
    throw new DataBackupError(
      'Another backup of this data runs (`foliwake docker backup`, or the one that `foliwake docker update` makes ' +
        'first). Nothing was changed; run this again when it is done.',
    );
  }
}
