// A site whose storage move is not finished: its storage is not reset, the site is not deleted, and no
// second move starts (STORAGE_MOVING) until the move is resumed to its end.
import { unfinishedRun } from '../../../operations/storage-move/move-runs.js';
import { withMoveStore } from '../../../operations/storage-move/move-store.js';
import { storageRefusal } from './errors.js';

/** Whether a move of the site's storage is not finished. */
export function isMoving(dbPath: string, siteId: string): Promise<boolean> {
  return withMoveStore(dbPath, ({ db }) => unfinishedRun(db, siteId) !== null);
}

export async function refuseWhileMoving(dbPath: string, siteId: string): Promise<void> {
  if (await isMoving(dbPath, siteId)) throw storageRefusal('STORAGE_MOVING');
}
