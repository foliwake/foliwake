// Live as the release view tells it: how many pages it has, whether its cache was refreshed, and what «Undo» on Pages
// goes back to, the version that the last publication of pages replaced. Undo is offered only when that version has
// pages. The version before a first publication is empty: going back to it would take the site offline, and that is
// never a mere «Undo» (History and the confirmation say what it does).
import { livePagesOf } from '../operations/live-pages.js';
import type { Site } from '../sites/config.js';
import type { Store } from '../store/types.js';
import { isObject } from './config-file.js';
import type { Channel } from './release.js';
import { type LiveDelivery, liveDelivery } from './release-delivery.js';

/** The operation that made a site release, as its record names it, and the release before it. */
export interface MadeBy {
  kind: string | null;
  parent: string | null;
}

export function madeByOf(record: unknown): MadeBy {
  const release = isObject(record) ? record : {};
  const operation = isObject(release.operation) ? release.operation : {};
  return {
    kind: typeof operation.kind === 'string' ? operation.kind : null,
    parent: typeof release.parent === 'string' ? release.parent : null,
  };
}

/** The version before the last publication. Null: live was made another way, or it is not known to have pages. */
export async function undoOf(
  { storageTarget }: Pick<Site, 'storageTarget'>,
  store: Pick<Store, 'get'>,
  { generation, madeBy }: Pick<Channel, 'generation' | 'madeBy'>,
): Promise<{ generation: number } | null> {
  if (madeBy.kind !== 'content_publish' || madeBy.parent === null) return null;
  const before = await livePagesOf(storageTarget, store, madeBy.parent);
  return before !== null && before.count > 0 ? { generation: generation - 1 } : null;
}

/** The recorded cache refresh of live; a state database that cannot be read says nothing about it. */
function deliveryOf(site: Site, { operation, release }: Channel): Promise<LiveDelivery> {
  const notRead = { pending: 0, lastError: null, finalDueAt: null, pendingAll: 0 };
  return liveDelivery(site.dbPath, operation, site, release).catch((): LiveDelivery => ({
    operation,
    state: 'unknown',
    ...notRead,
  }));
}

/**
 * `pages`: those of their own (null: not known); with none, every address answers «not found». `lastPage`: the only
 * one, without which the site is offline.
 */
export async function liveView(site: Site, store: Store, live: Channel | null) {
  if (live === null) return null;
  const { release, generation, at, code } = live;
  const [delivery, undo, own] = await Promise.all([
    deliveryOf(site, live),
    undoOf(site, store, live),
    livePagesOf(site.storageTarget, store, release),
  ]);
  return { release, generation, at, code, pages: own?.count ?? null, lastPage: own?.last ?? null, delivery, undo };
}
