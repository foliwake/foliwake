// A site whose storage move is not finished: its storage is not reset, the site is not deleted, and no
// second move starts (STORAGE_MOVING) until the move is resumed to its end.
import { keptRun, unfinishedRun } from '../../../operations/storage-move/move-runs.js';
import { withMoveStore } from '../../../operations/storage-move/move-store.js';
import { storageRefusal } from './errors.js';

/** Whether a move of the site's storage is not finished. */
export function isMoving(dbPath: string, siteId: string): Promise<boolean> {
  return withMoveStore(dbPath, ({ db }) => unfinishedRun(db, siteId) !== null);
}

/** Whether the site keeps an old copy from an earlier move (one at a time). */
export function keepsOldCopy(dbPath: string, siteId: string): Promise<boolean> {
  return withMoveStore(dbPath, ({ db }) => keptRun(db, siteId) !== null);
}

/** Refused while the site keeps an old copy: a new move would leave a second one. */
export async function refuseWhileKept(dbPath: string, siteId: string): Promise<void> {
  if (await keepsOldCopy(dbPath, siteId)) throw storageRefusal('STORAGE_PREVIOUS_KEPT');
}

export async function refuseWhileMoving(dbPath: string, siteId: string): Promise<void> {
  if (await isMoving(dbPath, siteId)) throw storageRefusal('STORAGE_MOVING');
}
