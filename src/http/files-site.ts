// A site as the upload routes need it (src/files/upload/context.ts FileSite): its store as its settings name it, its
// `files` setting, and this server process's own scratch folder for spooled uploads, under the site's state folder
// (src/files/upload/scratch-folder.ts: every process has its own, shared with none). The store is bound to the site and
// its conditional writes are probed (src/core/sites/bound-store.ts), since sessions, claims and objects rely on them.
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { boundStoreOf } from '../core/sites/bound-store.js';
import { credentialedSite } from '../core/sites/settings.js';
import type { CoreRuntime, CoreSite } from '../core/runtime.js';
import type { FileSite } from '../files/upload/context.js';
import { processScratchDir } from '../files/upload/scratch-folder.js';
import { checkBinding } from '../sites/binding.js';
import type { CredentialedSite } from '../sites/config.js';
import { fileRulesOf } from '../sites/file-settings.js';
import type { Store } from '../store/types.js';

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
  return isDeepStrictEqual(fileRulesOf(now), fileRulesOf(config)) ? null : 'files';
}

export async function fileSiteOf(runtime: CoreRuntime, site: CoreSite): Promise<FileSite> {
  const { config, store } = await boundStoreOf(runtime, site);
  const scratchDir = processScratchDir(path.join(config.stateDir, 'uploads'));
  return {
    id: site.id,
    store,
    storage: config.storageTarget,
    ...fileRulesOf(config),
    scratchDir,
    changed: () => changedSince(runtime, store, config),
  };
}
