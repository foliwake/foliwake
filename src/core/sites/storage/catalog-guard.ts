// A storage move of a site whose store holds a media catalog is refused (docs/contracts/media-catalog.md §2.4): its
// journal is committed by a root that every writer replaces in place, and what a copy of it would need (its keys as a
// protected class, a new epoch at the switch) does not exist yet. The current storage is read at the plan, at acceptance
// (before the slow checks and again right before the move is recorded), at a retry and a resume of a move whose switch
// could still happen, and by the run itself before its fence (operations/storage-move/switch.ts). A move fenced or
// committed is recovered as before. Moving a site with a catalog comes with a later amendment.
import { holdsCatalog } from '../../../catalog/journal/presence.js';
import type { MoveRun } from '../../../operations/storage-move/move-runs.js';
import { openStore } from '../../../store/open.js';
import type { CoreRuntime } from '../../runtime.js';
import { storeConfigOf } from './move-places.js';
import { switchFacts } from './move-reconcile.js';
import { storageRefusal } from './errors.js';
import type { SiteWithStorage } from './place.js';

/** Whether the site's current storage holds a catalog. */
export const siteHoldsCatalog = (current: SiteWithStorage): Promise<boolean> =>
  holdsCatalog(openStore(storeConfigOf(current)));

/** Refuses the move of a site whose storage holds a catalog (STORAGE_MOVE_CATALOG). */
export async function refuseCatalog(current: SiteWithStorage): Promise<void> {
  if (await siteHoldsCatalog(current)) throw storageRefusal('STORAGE_MOVE_CATALOG');
}

/**
 * Refuses another run of a move whose switch could still happen, when the storage holds a catalog now. Whether the
 * switch happened is read from the site itself (switchFacts: the state binding and the site entry), not from the
 * move's state: a move fenced or committed, its checkpoint written or not, goes on to its recovery.
 */
export async function refuseCatalogBeforeSwitch(runtime: CoreRuntime, current: SiteWithStorage, run: MoveRun) {
  if (run.fencedAt || run.committedAt) return;
  const facts = await switchFacts(runtime, run);
  if (facts.fenced || facts.committed) return;
  await refuseCatalog(current);
}
