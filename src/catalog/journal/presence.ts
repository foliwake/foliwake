// What a storage shows of a media catalog (docs/contracts/media-catalog.md §2.4), without reading the catalog itself.
import { isDeepStrictEqual } from 'node:util';

import type { BucketAdmin } from '../../store/bucket-admin.js';
import type { Store } from '../../store/types.js';
import { CATALOG_PREFIX, EPOCH_KEY, GENESIS_KEY } from './keys.js';
import type { CatalogScope } from './types.js';

/** A storage as it is looked at here. */
export interface CatalogPlace {
  store: Store;
  admin: Pick<BucketAdmin, 'list'>;
}

/** Whether the record at `key` names `scope`. */
async function isRecordOf(scope: CatalogScope, store: Store, key: string): Promise<boolean> {
  const read = await store.get(key);
  if (read.status !== 'ok') return false;
  try {
    return isDeepStrictEqual(JSON.parse(read.body.toString('utf8'))?.scope, { ...scope });
  } catch {
    return false;
  }
}

/**
 * Whether a storage that holds nothing but keys of a catalog may take the journal of `current` (contract §2.4, "Storage
 * that was used before"): it was this journal's storage before, by its genesis, or openings of `scope` that lost their
 * founder are all there is. An opening of another site is not: its genesis may still land beside this site's journal.
 */
export async function isLeftoverOf({ store, admin }: CatalogPlace, current: Store, scope: CatalogScope) {
  const theirs = await store.get(GENESIS_KEY);
  if (theirs.status !== 'ok') {
    if ((await store.get(EPOCH_KEY)).status === 'ok') return false;
    for await (const page of admin.list({ prefix: CATALOG_PREFIX })) {
      for (const { key } of page) if (!(await isRecordOf(scope, store, key))) return false;
    }
    return true;
  }
  const ours = await current.get(GENESIS_KEY);
  return ours.status === 'ok' && ours.body.equals(theirs.body);
}

/** Whether the storage holds any key of a catalog, an opening without genesis included. */
export async function holdsCatalogKey(admin: Pick<BucketAdmin, 'list'>): Promise<boolean> {
  for await (const page of admin.list({ prefix: CATALOG_PREFIX })) if (page.length > 0) return true;
  return false;
}
