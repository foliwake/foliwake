// The removal of a site's kept old copy: the storage a move left. Its `site.json` must name this site and
// that storage, else nothing is deleted (STORAGE_PREVIOUS_FOREIGN). Then every object goes, `site.json`
// last, so a removal that stopped is recognised and goes on; a folder on this server's disk is removed whole. A
// protected key (./protected-keys.ts) stays, and its folder with it.
// Without `site.json` the copy was removed already (it went last), unless the storage holds other objects
// (test files of a storage check under `_probe/` aside).
import { parse } from '../../sites/binding-records.js';
import { isLocalStore, openStore, removeLocalBucket } from '../../store/index.js';
import { DELETE_BATCH, type MoveTarget, deleteTestHooks } from './cancel.js';
import { mayRemoveFolder } from './protected-keys.js';
import { type Place, isMovedKey } from './records.js';

const SITE_JSON = 'site.json';

export type OldCopy = 'ours' | 'gone' | 'foreign';

/**
 * Whether the storage's `site.json` names this site and this storage target, names something else (or cannot
 * be read as a record), or is not there. Read through the bucket admin: a bucket or folder that is gone has
 * no `site.json` (no error).
 */
export async function siteRecordOf(target: MoveTarget, place: Place): Promise<'ours' | 'foreign' | 'none'> {
  const bytes = await place.admin.read(SITE_JSON);
  if (bytes === null) return 'none';
  return isOurs(target, parse(bytes)) ? 'ours' : 'foreign';
}

/** Whether the storage holds this site's old copy, nothing at all any more, or something else. */
export async function oldCopyOf(target: MoveTarget, place: Place): Promise<OldCopy> {
  const record = await siteRecordOf(target, place);
  if (record !== 'none') return record;
  for await (const page of place.admin.list()) if (page.some((item) => isMovedKey(item.key))) return 'foreign';
  return 'gone';
}

function isOurs(target: MoveTarget, record: unknown): boolean {
  if (typeof record !== 'object' || record === null) return false;
  const { site, storage_target: storageTarget } = record as Record<string, unknown>;
  return site === target.site && storageTarget === target.storageTarget;
}

/**
 * Deletes every object the place shows (protected keys are not) but `site.json`, in batches (`beforeDelete` runs before
 * each); answers how many.
 */
async function removeObjects(place: Place, beforeDelete: () => void): Promise<number> {
  let removed = 0;
  for await (const page of place.admin.list()) {
    const keys = page.map((item) => item.key).filter((key) => key !== SITE_JSON);
    for (let start = 0; start < keys.length; start += DELETE_BATCH) {
      await deleteTestHooks.beforeBatch?.('remove');
      beforeDelete();
      await place.admin.remove(keys.slice(start, start + DELETE_BATCH));
    }
    removed += keys.length;
  }
  return removed;
}

/** Empties the old copy (checked as ours by the caller): its objects, then `site.json`; answers how many. */
export async function emptyOldCopy(target: MoveTarget, place: Place, beforeDelete: () => void): Promise<number> {
  const store = openStore(target.config);
  if (isLocalStore(store) && (await mayRemoveFolder(target.config))) {
    const { objects } = await place.admin.count();
    await deleteTestHooks.beforeBatch?.('remove');
    beforeDelete();
    await removeLocalBucket(store);
    return objects;
  }
  const removed = await removeObjects(place, beforeDelete);
  beforeDelete();
  await place.admin.remove([SITE_JSON]);
  return removed;
}
