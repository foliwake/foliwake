// How an inspection opens a site's store: read-only, and never more. An S3-compatible bucket is only addressed (no
// bucket is created and nothing is probed). A local folder is opened through the filesystem store's read-only
// opening: the folder and its database must exist and be an exact store already; nothing is created, initialised
// or migrated, and its busy timeout is the request's (never past the deadline).
import { DATABASE_FILE, openFilesystemStoreReadOnly } from '@foliwake/versioned-repository/store/filesystem';

import { fileBucketRoot, isFileEndpoint } from '../sites/storage-config.js';
import { openStore } from '../store/open.js';
import type { S3StoreOptions } from '../store/s3.js';
import type { RequestBudget } from './budget.js';
import { InspectError } from './stop.js';
import type { ReadPrimitives } from './tracked-store.js';

/** An opened store and how to let it go once the build's lanes have drained. */
export interface OpenedStore {
  store: ReadPrimitives;
  close(): void;
}

function localStore(config: S3StoreOptions, budget: RequestBudget): OpenedStore {
  const root = fileBucketRoot(config.endpoint, config.bucket);
  try {
    const store = openFilesystemStoreReadOnly({
      root,
      databaseFile: DATABASE_FILE,
      busyTimeoutMs: budget.databaseBusyMs(),
    });
    return { store, close: () => store.close() };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new InspectError('STORE_UNAVAILABLE', `The storage folder holds no readable store; nothing was created.`, {
      reason,
    });
  }
}

/** The site's store, opened read-only. Throws InspectError('STORE_UNAVAILABLE'). */
export function openReadOnlyStore(config: S3StoreOptions, budget: RequestBudget): OpenedStore {
  if (isFileEndpoint(config.endpoint)) return localStore(config, budget);
  return { store: openStore(config), close: () => {} };
}
