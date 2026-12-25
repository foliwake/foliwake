// What a storage shows of a media catalog (docs/contracts/media-catalog.md §2.4), without reading the catalog itself.
import type { BucketAdmin } from '../../store/bucket-admin.js';
import type { Store } from '../../store/types.js';
import { CATALOG_PREFIX, EPOCH_KEY, GENESIS_KEY } from './keys.js';

/**
 * Whether the store holds a catalog: its root, or genesis of a bootstrap that stopped before its root. What a storage
 * move refuses to move; the move reads it at its checks and again at its switch.
 */
export async function holdsCatalog(store: Store): Promise<boolean> {
  for (const key of [EPOCH_KEY, GENESIS_KEY]) {
    if ((await store.get(key)).status === 'ok') return true;
  }
  return false;
}

/** Whether the storage holds any key of a catalog, an opening without genesis included. */
export async function holdsCatalogKey(admin: Pick<BucketAdmin, 'list'>): Promise<boolean> {
  for await (const page of admin.list({ prefix: CATALOG_PREFIX })) if (page.length > 0) return true;
  return false;
}
