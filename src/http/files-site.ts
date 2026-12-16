// A site as the upload routes need it (src/files/upload/context.ts FileSite): its store as its settings name it, its
// `files` setting, and this server process's own scratch folder for spooled uploads, under the site's state folder
// (src/files/upload/scratch-folder.ts: every process has its own, shared with none). The store must be bound to the
// site (src/sites/binding.ts, intent `use`, as every write of a site checks): a storage setting that names another
// site's bucket is refused before anything is read or written there. Then the store's conditional writes are probed
// (C1–C5, as before any write of a publisher: src/operations/site-content.ts); a store that does not hold them is
// refused, since sessions, claims and objects rely on them.
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { credentialedSite } from '../core/sites/settings.js';
import type { CoreRuntime, CoreSite } from '../core/runtime.js';
import type { FileSite } from '../files/upload/context.js';
import { processScratchDir } from '../files/upload/scratch-folder.js';
import { checkBinding } from '../sites/binding.js';
import type { CredentialedSite } from '../sites/config.js';
import type { Store } from '../store/types.js';
import { StoreError } from '../store/errors.js';
import { ensureBucket, openStore } from '../store/index.js';
import { ensurePersistedCapabilities } from '../store/persisted-capabilities.js';

// The store's conditional writes, probed (a success is reused for a while, also by a new process of the server).
async function requireCapabilities(store: Store, config: CredentialedSite): Promise<void> {
  const capabilities = await ensurePersistedCapabilities(store, { stateDir: config.stateDir, config: config.store });
  if (capabilities.ok) return;
  throw new StoreError('unsupported', `${config.storageTarget}: ${capabilities.failures.join('; ')}`);
}

// What changed at the site since `config` was read: its settings name another storage, or the storage is not bound to
// the site any more (a finished move fences the old one); or its `files` setting differs.
async function changedSince(runtime: CoreRuntime, store: Store, config: CredentialedSite) {
  const now = await credentialedSite(runtime, config.id);
  if (now.storageTarget !== config.storageTarget) return 'storage';
  const isBound = await checkBinding({ store, site: config, intent: 'use' }).then(
    () => true,
    () => false,
  );
  if (!isBound) return 'storage';
  return isDeepStrictEqual(now.data ?? null, config.data ?? null) ? null : 'files';
}

export async function fileSiteOf(runtime: CoreRuntime, site: CoreSite): Promise<FileSite> {
  const config = await credentialedSite(runtime, site.id);
  const store = openStore(config.store);
  await ensureBucket(store, { create: false }); // only initialising a site creates its bucket
  await checkBinding({ store, site: config, intent: 'use' });
  await requireCapabilities(store, config);
  const scratchDir = processScratchDir(path.join(config.stateDir, 'uploads'));
  return {
    id: site.id,
    store,
    storage: config.storageTarget,
    settings: config.data ?? null,
    scratchDir,
    changed: () => changedSince(runtime, store, config),
  };
}
