// A storage move of a site whose store holds a media catalog is refused (docs/contracts/media-catalog.md §2.4): its
// journal is committed by a root that every writer replaces in place, and no writer of it takes part in the switch,
// so a copy could miss commits that land in the old storage. The current storage is read at the plan, at acceptance
// (before the slow checks and again right before the move is recorded), at a retry and a resume of a move that has not
// switched, and by the run itself at the switch (operations/storage-move/switch.ts). Moving a site with a catalog comes
// with a later amendment.
import { holdsCatalog } from '../../../catalog/journal/presence.js';
import type { MoveState } from '../../../operations/storage-move/records.js';
import { openStore } from '../../../store/open.js';
import { storeConfigOf } from './move-places.js';
import { storageRefusal } from './errors.js';
import type { SiteWithStorage } from './place.js';

/** Whether the site's current storage holds a catalog. */
export const siteHoldsCatalog = (current: SiteWithStorage): Promise<boolean> =>
  holdsCatalog(openStore(storeConfigOf(current)));

/** Refuses the move of a site whose storage holds a catalog (STORAGE_MOVE_CATALOG). */
export async function refuseCatalog(current: SiteWithStorage): Promise<void> {
  if (await siteHoldsCatalog(current)) throw storageRefusal('STORAGE_MOVE_CATALOG');
}

/** The states of a move that has not reached its switch: one that switched, or may have, is left to recovery. */
const BEFORE_SWITCH: readonly MoveState[] = ['copying', 'verifying', 'stopped', 'failed'];

/** Refuses another run of a move that has not switched yet, when the storage holds a catalog now. */
export async function refuseCatalogBeforeSwitch(current: SiteWithStorage, state: MoveState): Promise<void> {
  if (BEFORE_SWITCH.includes(state)) await refuseCatalog(current);
}
