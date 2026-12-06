// The binding check every writer of a site's storage makes inside its state lease, right before it writes:
// the state binding (`<stateDir>/site-binding.json`) must still name the storage the writer's settings name.
// A check made when the writer opened is not enough: a storage move may rewrite the binding (its fence)
// while the writer waits for the lease, and the writer would then write into the storage the site left.
import type { StateLock } from '../shared/state-lock.js';
import { SiteBindingError, readStateBinding } from './binding-records.js';

export interface GuardedSite {
  id: string;
  stateDir: string;
  storageTarget: string;
}

/**
 * Refused (SITE_STATE_CONFLICT) when the state is bound to another site or storage than these settings
 * name. A state without a binding yet (a site's first release writes it first) passes.
 */
export async function guardStateBinding(site: GuardedSite): Promise<void> {
  const record = await readStateBinding(site.stateDir);
  if (!record) return;
  if (record.site === site.id && record.storage_target === site.storageTarget) return;
  const message =
    `The state of site "${site.id}" is bound to other storage (${record.storage_target}) than these settings ` +
    `name (${site.storageTarget}): the site's storage moved. Read the site's settings again. Nothing was changed.`;
  throw new SiteBindingError('SITE_STATE_CONFLICT', message, { state: record });
}

/** A state lock whose every run checks `guard` first, inside the lease. Without a guard, the lock itself. */
export function guardedLock(lock: StateLock, guard?: (() => Promise<void>) | null): StateLock {
  if (!guard) return lock;
  const run: StateLock['run'] = (command, fn) =>
    lock.run(command, async () => {
      await guard();
      return fn();
    });
  return { ...lock, run };
}
