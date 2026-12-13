// A site as the upload routes need it (src/files/upload/context.ts FileSite): its store as its settings name it, its
// `files` setting, and a scratch folder under its state folder on this server for spooled uploads. The store must be
// bound to the site (src/sites/binding.ts, intent `use`, as every write of a site checks): a storage setting that
// names another site's bucket is refused before anything is read or written there.
import path from 'node:path';

import { credentialedSite } from '../core/sites/settings.js';
import type { CoreRuntime, CoreSite } from '../core/runtime.js';
import type { FileSite } from '../files/upload/context.js';
import { checkBinding } from '../sites/binding.js';
import { ensureBucket, openStore } from '../store/index.js';

export async function fileSiteOf(runtime: CoreRuntime, site: CoreSite): Promise<FileSite> {
  const config = await credentialedSite(runtime, site.id);
  const store = openStore(config.store);
  await ensureBucket(store, { create: false }); // only initialising a site creates its bucket
  await checkBinding({ store, site: config, intent: 'use' });
  return { id: site.id, store, settings: config.data ?? null, scratchDir: path.join(config.stateDir, 'uploads') };
}
