// A site's store as a route or a procedure that writes objects outside a publisher needs it. The store must be bound
// to the site (src/sites/binding.ts, intent `use`, as every write of a site checks): a storage setting that names
// another site's bucket is refused before anything is read or written there. Then the store's conditional writes are
// probed (C1–C5, as before any write of a publisher: src/operations/site-content.ts); a store that does not hold them
// is refused.
import { checkBinding } from '../../sites/binding.js';
import type { CredentialedSite } from '../../sites/config.js';
import { StoreError } from '../../store/errors.js';
import { ensureBucket, openStore } from '../../store/index.js';
import { ensurePersistedCapabilities } from '../../store/persisted-capabilities.js';
import type { Store } from '../../store/types.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import { credentialedSite } from './settings.js';

export interface BoundStore {
  config: CredentialedSite;
  store: Store;
}

// The store's conditional writes, probed (a success is reused for a while, also by a new process of the server).
async function requireCapabilities(store: Store, config: CredentialedSite): Promise<void> {
  const capabilities = await ensurePersistedCapabilities(store, { stateDir: config.stateDir, config: config.store });
  if (capabilities.ok) return;
  throw new StoreError('unsupported', `${config.storageTarget}: ${capabilities.failures.join('; ')}`);
}

export async function boundStoreOf(runtime: CoreRuntime, site: Pick<CoreSite, 'id'>): Promise<BoundStore> {
  return boundStoreFor(await credentialedSite(runtime, site.id));
}

/** The same for settings already read. */
export async function boundStoreFor(config: CredentialedSite): Promise<BoundStore> {
  const bound = await readableStoreFor(config);
  await requireCapabilities(bound.store, config);
  return bound;
}

/**
 * The store of a site for work that only reads it: bound to the site as above, but not probed. A probe writes and
 * deletes objects and keeps a record in the state directory.
 */
export async function readableStoreFor(config: CredentialedSite): Promise<BoundStore> {
  const store = openStore(config.store);
  await ensureBucket(store, { create: false }); // only initialising a site creates its bucket
  await checkBinding({ store, site: config, intent: 'use' });
  return { config, store };
}
