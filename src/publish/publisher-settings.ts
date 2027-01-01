// The options of one publisher, checked and with their defaults, moved from index.ts createPublisher:
// the store, the state database, the working directory and its content root are required or derived;
// the origin that every operation pins is normalised once.
import path from 'node:path';

import { publicOrigin } from '@foliwake/release-formats/discovery';

import type { PublisherOptions } from './publisher-types.js';
import { DEFAULT_MAX_RECORD_BYTES } from './size-gate.js';
import { verifyExistingOf } from './upload-session.js';
import type { Store } from '../store/types.js';

function recordBudget(maxRecordBytes: number) {
  if (!Number.isSafeInteger(maxRecordBytes) || maxRecordBytes <= 0) {
    throw new TypeError('createPublisher: `maxRecordBytes` must be a positive whole number of bytes');
  }
  return maxRecordBytes;
}

export function publisherSettings({
  store: storeOption,
  dbPath,
  cwd: cwdOption,
  contentRoot,
  sourceRoots = null,
  pinWithLinks = null,
  known = null,
  mapper = null,
  sourcePlugins = [],
  site = 'local',
  purger,
  settleDelayMs = 15000,
  now = () => new Date(),
  hooks = {},
  onProgress,
  repository = null,
  lockWaitMs = 60000,
  records = null,
  liveUrl,
  imageResize,
  imageLoading,
  data = null,
  collections = null,
  settingsDelivery,
  redirects,
  assets = null,
  fileCeilings,
  deliveryCeiling = null,
  linkIntent = null,
  objectConcurrency,
  verifyExisting,
  maxRecordBytes = DEFAULT_MAX_RECORD_BYTES,
}: PublisherOptions = {}) {
  if (!storeOption) throw new TypeError('createPublisher: `store` is required');
  if (!dbPath) throw new TypeError('createPublisher: `dbPath` is required');
  if (typeof cwdOption !== 'string' || !path.isAbsolute(cwdOption)) {
    throw new TypeError('createPublisher: `cwd` must be absolute');
  }
  const store: Store = storeOption; // checked above
  const cwd: string = cwdOption; // checked above
  const root = contentRoot ?? path.join(cwd, 'content');
  return {
    store,
    dbPath,
    cwd,
    root,
    sourceRoots,
    pinWithLinks,
    known,
    mapper,
    sourcePlugins,
    site,
    purger,
    settleDelayMs,
    now,
    hooks,
    onProgress,
    repository,
    lockWaitMs,
    records,
    /** The origin of the site's live address, as canonical links use it, pinned on every new operation; null: none. */
    liveOrigin: publicOrigin(liveUrl),
    imageResize,
    imageLoading,
    data,
    collections,
    settingsDelivery,
    redirects,
    assets,
    fileCeilings,
    deliveryCeiling,
    linkIntent,
    objectConcurrency,
    verifyExisting: verifyExistingOf(verifyExisting),
    maxRecordBytes: recordBudget(maxRecordBytes),
  };
}

export type PublisherSettings = ReturnType<typeof publisherSettings>;
