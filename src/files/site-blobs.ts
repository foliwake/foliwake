// The site's store as a sync's pointer lookup (file-layer §4): before a snapshot with a pointer can be selected, the
// blob it names must be in the store with a validation receipt (an object without one is checked once and gets one,
// upload/stored.ts). The store is opened on the first pointer only, so a sync without pointers never touches it, and
// it must be bound to the site (intent `use`, as for the upload routes) before a receipt is written there. A store
// that cannot be asked makes the pointer `unavailable`: the page fails the sync, nothing is selected.
import { verifyExistingOf } from '../publish/upload-session.js';
import { checkBinding } from '../sites/binding.js';
import type { CredentialedSite } from '../sites/config.js';
import { openStore } from '../store/index.js';
import type { Store } from '../store/types.js';
import type { BlobLookup } from './pointed.js';
import { storedState } from './upload/stored.js';

const missingCredentials = (config: CredentialedSite): string =>
  `the store credentials are missing (${config.missingCredentials.join(', ')})`;

async function boundStore(config: CredentialedSite): Promise<Store> {
  const store = openStore(config.store);
  await checkBinding({ store, site: config, intent: 'use' });
  return store;
}

/** The lookup a sync of this site asks about pointers. */
export function siteBlobLookup(config: CredentialedSite): BlobLookup {
  let opened: Promise<Store> | null = null;
  const verifyExisting = verifyExistingOf(undefined);
  return {
    async find(file, signal) {
      if (config.missingCredentials.length > 0) return { status: 'unavailable', reason: missingCredentials(config) };
      opened ??= boundStore(config);
      return storedState(await opened, file, verifyExisting, { signal });
    },
  };
}
