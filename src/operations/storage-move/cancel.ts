// What a cancelled move takes out of the storage it was moving to: every object the storage holds now that
// it did not hold before the move (the move recorded those keys once, before it wrote anything), then the
// storage's `site.json` when the move wrote it, or the whole folder when the move made it. Objects the
// storage held before (a move back onto the kept old copy) are never deleted; the refs a move back wrote
// over the old copy's own are put back first (./saved-refs.ts). Every step can run again.
import type { DatabaseSync } from 'node:sqlite';

import { readSiteBinding } from '../../sites/binding-records.js';
import { isLocalStore, openStore, removeLocalBucket } from '../../store/index.js';
import type { S3StoreOptions } from '../../store/s3.js';
import type { Row } from './move-ledger-rows.js';
import { mayRemoveFolder } from './protected-keys.js';
import { type Place, RECEIPTS, isMovedKey, isReceiptKey } from './records.js';

/**
 * Deletes sent at once: as many as the bucket admin sends together, so every request of a batch is sent
 * right after the check that the work still holds its claim.
 */
export const DELETE_BATCH = 8;

/**
 * A test seam, never set by the engine: runs before each batch of deletes of a cancel or of the removal of
 * an old copy (a test kills the process there, or takes the work from its operation).
 */
export const deleteTestHooks: { beforeBatch?: (work: 'cancel' | 'remove') => void | Promise<void> } = {};

const LISTED_SQL = 'SELECT target_listed_at FROM storage_moves WHERE id = ?';
const HELD_SQL = 'SELECT 1 FROM storage_move_target_keys WHERE move_id = ? AND key = ?';

/** Whether the move recorded what the storage held before it wrote anything (else it wrote nothing yet). */
const targetListed = (db: DatabaseSync, moveId: string): boolean =>
  Boolean((db.prepare(LISTED_SQL).get(moveId) as Row | undefined)?.target_listed_at);

/**
 * Deletes from `target` every moved key it did not hold before the move, in batches; `beforeDelete` runs
 * before each batch (it stops a run that is no longer the cancel's). Answers how many keys were deleted.
 */
export async function removeAdded(
  db: DatabaseSync,
  moveId: string,
  target: Place,
  beforeDelete: () => void,
): Promise<number> {
  if (!targetListed(db, moveId)) return 0;
  const held = db.prepare(HELD_SQL);
  // The list of an earlier version names no receipts: those there may be the storage's own, and stay.
  const listsReceipts = held.get(moveId, RECEIPTS) !== undefined;
  const isWritten = (key: string) => isMovedKey(key) || (listsReceipts && isReceiptKey(key));
  let removed = 0;
  for await (const page of target.admin.list()) {
    const added = page.map((item) => item.key).filter((key) => isWritten(key) && !held.get(moveId, key));
    for (let start = 0; start < added.length; start += DELETE_BATCH) {
      const batch = added.slice(start, start + DELETE_BATCH);
      await deleteTestHooks.beforeBatch?.('cancel');
      beforeDelete();
      await target.admin.remove(batch);
      removed += batch.length;
    }
  }
  return removed;
}

export interface MoveTarget {
  site: string;
  /** The storage target the move's `site.json` names. */
  storageTarget: string;
  config: S3StoreOptions;
  /** The move made the target's folder (local disk). */
  createdFolder: boolean;
}

/**
 * The record that marks the target as this site's copy, when the move wrote it: deleted only while it
 * names this site and this target. A folder the move made is removed whole instead (nothing else was in it), unless it
 * holds a protected key.
 */
export async function removeTargetRecord(target: MoveTarget, place: Place, beforeDelete: () => void) {
  const store = openStore(target.config);
  if (target.createdFolder && isLocalStore(store) && (await mayRemoveFolder(target.config))) {
    beforeDelete();
    await removeLocalBucket(store);
    return;
  }
  const binding = await readSiteBinding(place.store).catch(() => null);
  if (binding?.site !== target.site || binding.storage_target !== target.storageTarget) return;
  beforeDelete();
  await place.admin.remove(['site.json']);
}
