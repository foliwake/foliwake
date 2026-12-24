// A storage move of a site whose store holds a media catalog is refused (docs/contracts/media-catalog.md §2.4): its
// journal is committed by a root that every writer replaces in place, and no writer of it takes part in the switch,
// so a copy could miss commits that land in the old storage. The guard reads the root and genesis of the current
// storage; either one present refuses the move. Moving a site with a catalog comes with a later amendment.
import { EPOCH_KEY, GENESIS_KEY } from '../../../catalog/journal/keys.js';
import { openStore } from '../../../store/open.js';
import { storeConfigOf } from './move-places.js';
import { storageRefusal } from './errors.js';
import type { SiteWithStorage } from './place.js';

/** Whether the site's current storage holds a catalog: its root, or genesis (a bootstrap that stopped). */
export async function holdsCatalog(current: SiteWithStorage): Promise<boolean> {
  const store = openStore(storeConfigOf(current));
  for (const key of [EPOCH_KEY, GENESIS_KEY]) {
    if ((await store.get(key)).status === 'ok') return true;
  }
  return false;
}

/** Refuses the move of a site whose storage holds a catalog (STORAGE_MOVE_CATALOG). */
export async function refuseCatalog(current: SiteWithStorage): Promise<void> {
  if (await holdsCatalog(current)) throw storageRefusal('STORAGE_MOVE_CATALOG');
}
