// The named versions of a site as the dashboard changes them: each change runs inside the site's state
// lease with the site's binding checked there (../sites/binding-guard.ts), like every other writer of the
// site's storage. A change waits while a storage move switches the site over; one that waited for the switch
// and finds the site moved is refused (NAMES_STORAGE_MOVED, try again: it then writes to the new storage).
import { StateLockedError } from '../shared/state-lock.js';
import { SiteBindingError } from '../sites/binding-records.js';
import { guardStateBinding } from '../sites/binding-guard.js';
import type { Site } from '../sites/config.js';
import { withStateLease } from '../sources/snapshots.js';
import { openStore } from '../store/index.js';
import type { Store } from '../store/types.js';
import { NameProblem, type NamedVersionsOptions } from './names.js';

type NamesStore = Pick<Store, 'get' | 'putCreateOnly' | 'putIfMatch'>;

function refusalOf(error: unknown): unknown {
  if (error instanceof SiteBindingError) {
    const message = "The site's storage moved while the name was being saved; nothing was changed. Try again.";
    return new NameProblem(503, 'NAMES_STORAGE_MOVED', message);
  }
  if (error instanceof StateLockedError) {
    return new NameProblem(503, 'NAMES_BUSY', 'The site is busy with another change; nothing was changed. Try again.');
  }
  return error;
}

/** The binding check of the lease: the site's state binding names the storage its settings name. */
async function checkBinding(site: Site): Promise<void> {
  if (site.stateDir && site.storageTarget) await guardStateBinding({ ...site, storageTarget: site.storageTarget });
}

/**
 * Runs one change of the names record inside the site's lease, its binding checked first. A site the
 * history admin knows without a state database (none on a configured server) changes as it is.
 */
export function namesLease(site: Site): NonNullable<NamedVersionsOptions['lease']> {
  return async (change) => {
    if (!site.dbPath) return change();
    try {
      return await withStateLease(
        site,
        'history names',
        () => new Date(),
        async () => {
          await checkBinding(site);
          return change();
        },
      );
    } catch (error) {
      throw refusalOf(error);
    }
  };
}

/** The options of a site's named versions: its store (or the one given) and its lease. */
export function namesOptionsOf(site: Site, namesStore?: (site: Site) => NamesStore): NamedVersionsOptions {
  const store = namesStore ? namesStore(site) : openStore(site.store as Parameters<typeof openStore>[0]);
  return { site: site.id, store, lease: namesLease(site) };
}
