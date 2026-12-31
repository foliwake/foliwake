// The options of one publisher, checked and with their defaults, moved from index.ts createPublisher:
// the store, the state database, the working directory and its content root are required or derived;
// the origins that every operation pins are checked and normalised once.
import path from 'node:path';

import { publicOrigin } from '@foliwake/release-formats/discovery';

import { normalizeSitemapOrigin, sitemapOriginProblem } from './indexes.js';
import type { PublisherOptions } from './publisher-types.js';
import { DEFAULT_MAX_RECORD_BYTES } from './size-gate.js';
import { verifyExistingOf } from './upload-session.js';
import type { Store } from '../store/types.js';

/** The origins every new operation pins; null: not configured. */
export interface PinnedOrigins {
  /** The site's `sitemap.origin`, for the sitemap of query.yaml. */
  sitemapOrigin: string | null;
  /** The origin of the site's `liveUrl`, as canonical links use it. */
  liveOrigin: string | null;
}

type OriginOptions = Pick<PublisherOptions, 'sitemapOrigin' | 'liveUrl'>;

function pinnedOrigins({ sitemapOrigin = null, liveUrl }: OriginOptions): PinnedOrigins {
  if (sitemapOrigin !== null && sitemapOriginProblem(sitemapOrigin) !== null) {
    throw new TypeError(`createPublisher: \`sitemapOrigin\` ${sitemapOriginProblem(sitemapOrigin)}`);
  }
  return {
    sitemapOrigin: sitemapOrigin === null ? null : normalizeSitemapOrigin(sitemapOrigin),
    liveOrigin: publicOrigin(liveUrl),
  };
}

export function publisherSettings({
  store: storeOption,
  dbPath,
  cwd: cwdOption,
  contentRoot,
  sourceRoots = null,
  pinWithLinks = null,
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
  sitemapOrigin,
  liveUrl,
  imageResize,
  imageLoading,
  data = null,
  collections = null,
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
  if (!Number.isSafeInteger(maxRecordBytes) || maxRecordBytes <= 0) {
    throw new TypeError('createPublisher: `maxRecordBytes` must be a positive whole number of bytes');
  }
  const origins = pinnedOrigins({ sitemapOrigin, liveUrl });
  const root = contentRoot ?? path.join(cwd, 'content');
  return {
    store,
    dbPath,
    cwd,
    root,
    sourceRoots,
    pinWithLinks,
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
    origins,
    imageResize,
    imageLoading,
    data,
    collections,
    redirects,
    assets,
    fileCeilings,
    deliveryCeiling,
    linkIntent,
    objectConcurrency,
    verifyExisting: verifyExistingOf(verifyExisting),
    maxRecordBytes,
  };
}

export type PublisherSettings = ReturnType<typeof publisherSettings>;
