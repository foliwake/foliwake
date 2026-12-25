// What a storage shows of a media catalog (docs/contracts/media-catalog.md §2.4), without reading the catalog itself.
import type { BucketAdmin } from '../../store/bucket-admin.js';
import type { Store } from '../../store/types.js';
import { CATALOG_PREFIX, EPOCH_KEY, GENESIS_KEY } from './keys.js';

/**
 * Whether a storage that holds nothing but keys of a catalog may take the journal of `current` (contract §2.4, "Storage
 * that was used before"): it was this journal's storage before, by its genesis, or an opening that lost its founder is
 * all there is.
 */
export async function isLeftoverOf(storage: Store, current: Store): Promise<boolean> {
  const theirs = await storage.get(GENESIS_KEY);
  if (theirs.status !== 'ok') return (await storage.get(EPOCH_KEY)).status !== 'ok';
  const ours = await current.get(GENESIS_KEY);
  return ours.status === 'ok' && ours.body.equals(theirs.body);
}

/** Whether the storage holds any key of a catalog, an opening without genesis included. */
export async function holdsCatalogKey(admin: Pick<BucketAdmin, 'list'>): Promise<boolean> {
  for await (const page of admin.list({ prefix: CATALOG_PREFIX })) if (page.length > 0) return true;
  return false;
}
