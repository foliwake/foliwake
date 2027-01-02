// One site's handler state for one channel. Every call creates its own record, body and eligibility
// caches: two handlers never share a decision, even when release IDs or asset hashes coincide.
// Nothing here is global.
import type { LookupVersionId } from '@foliwake/release-formats/lookups';
import type { ServerResponse } from 'node:http';

import {
  type Channel,
  type SiteRefRecord,
  type SiteReleaseId,
  createRawReader,
} from '@foliwake/versioned-repository/foliwake-records';
import type { GetResult, HeadResult, Store } from '@foliwake/versioned-repository/store';
import { listenerReaderLevel } from '@foliwake/release-formats/site-settings';
import type { AccessConfig } from '@foliwake/release-formats/access';
import { type BranchLabel, DEFAULT_BRANCH, branchLabel, branchNameProblem } from '@foliwake/release-formats/branches';
import { redirectTables } from './redirect-lookup.js';
import { BoundedMap, createRecordCache } from './bounded-map.js';
import { liveUrlOrigin } from './live-delivery.js';
import type { IndexReadState } from './index-reads.js';
import { type DiscoveryFacts, discoveryFactsOf } from './discovery.js';
import { type AccessControl, type AssetStreams, type Log, type SiteDiscoveryFacts, logToStderr } from './options.js';
import type { ReadLimits } from './read-limits.js';
import { type RefusalLog, createRefusalLog } from './grant-refusals.js';
import type { ReaderGrantVerifier } from './reader-grant.js';
import type { ReaderProvider } from './reader-provider.js';
import { CHANNELS } from './release-reads.js';
import type { ResponseCache } from './response-cache.js';
import type { SliceSize } from './slices.js';
import { type WalkPlaces, createWalkPlaces } from './walk-places.js';

const BODY_CACHE_BYTES = 32 * 1024 * 1024;
const ASSET_SIZE_ENTRIES = 2000;

export interface SiteHandlerOptions {
  store: Pick<Store, 'get' | 'head' | 'getStream' | 'readBounded'>;
  site?: string;
  channel?: Channel;
  authToken?: string | null;
  defaultBranch?: string;
  siteHeader?: string | null;
  access?: AccessControl | null;
  responseCache?: ResponseCache | null;
  /** Live only, and never with a responseCache: who gets the full version of a page (reader-access.ts). */
  readers?: ReaderProvider | null;
  /** Live only, and never with a responseCache: checks the grants of application servers (reader-access.ts). */
  readerGrants?: ReaderGrantVerifier | null;
  assetStreams?: AssetStreams | null;
  /** The runtime drops Content-Length from a streamed body (the Worker): restate it (responses.ts). */
  streamLengthHeader?: boolean;
  readLimits?: ReadLimits | null;
  /** Live only: large indexed files are also offered in slices of this size (slices.ts). */
  slices?: SliceSize | null;
  /** Live only: the site's public address; pages name their canonical address under it. */
  liveUrl?: string | null;
  /** Both channels: the public addresses of the discovery document. */
  discovery?: SiteDiscoveryFacts | null;
  log?: Log;
}

/** Per request: where a cacheable response of this request is stored. */
export interface CacheTarget {
  retryWithToken?: boolean;
  key: string;
  freshUntil: number | null;
  tags: string[];
  siteRef?: SiteRefRecord;
}

export interface HandlerState extends IndexReadState {
  boundedRedirectReads: boolean;
  redirectTables: ReturnType<typeof redirectTables>;
  site: string;
  channel: Channel;
  authToken: string | null;
  defaultLabel: BranchLabel;
  /** Multi-site mode: sent as X-Foliwake-Site on every response. */
  siteHeader: string | null;
  access: AccessControl | null;
  responseCache: ResponseCache | null;
  readers: ReaderProvider | null;
  /** null: the site has no keys for grants, and the header means nothing. */
  grants: { verify: ReaderGrantVerifier; logRefusal: RefusalLog } | null;
  assetStreams: AssetStreams | null;
  streamLengthHeader: boolean;
  slices: SliceSize | null;
  /** The origin of the site's public live address; null: pages name no canonical address. */
  liveUrl: string | null;
  /** The public addresses `/.well-known/foliwake.json` names (origins only). */
  discovery: DiscoveryFacts;

  // Proven-positive eligibility (contract §2.1): grows only by walking the
  // committed chain from the current live reference. Negative results are never kept.
  /** Site release IDs known to be on this channel's committed chain. */
  committed: Set<string>;
  /** Live site release IDs walked. On a live handler without limits this is the same set as `committed`. */
  liveCommitted: Set<string>;
  /**
   * With limits: releases of `committed` and `liveCommitted` learned by walks that stopped short, each with
   * its parent, so the next walk goes on below them (chain-walks.ts).
   */
  committedLearned: Map<string, SiteReleaseId | null>;
  liveCommittedLearned: Map<string, SiteReleaseId | null>;
  /** Counts the times evidence over its budget was dropped. */
  evidenceGeneration: number;
  /** With limits: how far walks have looked for each media file and live code release (walk-places.ts). */
  mediaPlaces: WalkPlaces;
  liveCodePlaces: WalkPlaces;
  /** '<prefix>media/<hex>.<ext>'. */
  eligibleMedia: Set<string>;
  /** Versions of lookups in learned releases, whose pictures were not asked for yet. */
  unreadLookups: Set<LookupVersionId>;
  /** Code release ID -> its declared file paths (immutable record). */
  codeFiles: Map<string, Set<string>>;
  /** Code release IDs on the committed live chain. */
  liveCode: Set<string>;
  /** Code named by a committed migration preview, on the preview listener. */
  migrationCode: Set<string>;
  // Branch evidence (preview listener only), per label; only proven positives.
  /** Label -> committed selection IDs. */
  branchSeen: Map<string, Set<string>>;
  /** Label -> code release IDs. */
  branchCode: Map<string, Set<string>>;

  /** The release whose sitemap was last refused and logged. */
  refusedSitemap: string | null;
  cacheTargets: WeakMap<ServerResponse, CacheTarget>;
  /** Responses authorized by a service token: send() keeps them out of every downstream cache. */
  closedResponses: WeakSet<ServerResponse>;
  /** Code release ID -> its rules (immutable), null when it has no access.yaml. */
  accessConfigs: Map<string, AccessConfig | null>;
  /** The size of a stored object without its bytes; null when neither the streams nor the store can tell it. */
  objectHead: ((key: string) => Promise<HeadResult>) | null;
  /** Media key -> the size of the file, for the formats whose delivery depends on it (ranges-only-assets.ts). */
  assetSizes: BoundedMap<number>;
  /** Asset key -> the read in progress. */
  assetReads: Map<string, Promise<GetResult>>;
}

function assertLiveOnlyOptions(
  { authToken, access, responseCache, readers, readerGrants, readLimits, slices, liveUrl }: SiteHandlerOptions,
  channel: Channel,
): void {
  if (authToken != null && channel !== 'preview') {
    throw new TypeError('authToken is only supported for the preview channel');
  }
  if (access != null && channel !== 'live') {
    throw new TypeError('access is only supported for the live channel');
  }
  if (responseCache != null && channel !== 'live') {
    throw new TypeError('responseCache is only supported for the live channel');
  }
  if (readers != null && channel !== 'live') {
    throw new TypeError('readers is only supported for the live channel');
  }
  if (readers != null && responseCache != null) {
    throw new TypeError('readers and responseCache exclude each other: a cached answer is the same for every reader');
  }
  if (readerGrants != null && channel !== 'live') {
    throw new TypeError('readerGrants is only supported for the live channel');
  }
  if (readerGrants != null && responseCache != null) {
    throw new TypeError('readerGrants and responseCache exclude each other: a grant is for one answer');
  }
  if (readLimits != null && channel !== 'live') {
    throw new TypeError('readLimits is only supported for the live channel');
  }
  if (slices != null && channel !== 'live') {
    throw new TypeError('slices is only supported for the live channel');
  }
  if (liveUrl != null && channel !== 'live') {
    throw new TypeError('liveUrl is only supported for the live channel');
  }
}

function objectHeadOf({ store, assetStreams }: SiteHandlerOptions): HandlerState['objectHead'] {
  if (assetStreams) return (key) => assetStreams.head(key);
  return store.head ? (key) => store.head!(key) : null;
}

type Evidence = Pick<
  HandlerState,
  | 'committedLearned'
  | 'liveCommittedLearned'
  | 'evidenceGeneration'
  | 'mediaPlaces'
  | 'liveCodePlaces'
  | 'eligibleMedia'
  | 'unreadLookups'
  | 'codeFiles'
  | 'liveCode'
  | 'migrationCode'
  | 'branchSeen'
  | 'branchCode'
>;

/** What walks of the committed chains have proven so far: nothing. */
function noEvidence(): Evidence {
  return {
    committedLearned: new Map(),
    liveCommittedLearned: new Map(),
    evidenceGeneration: 0,
    mediaPlaces: createWalkPlaces(),
    liveCodePlaces: createWalkPlaces(),
    eligibleMedia: new Set(),
    unreadLookups: new Set(),
    codeFiles: new Map(),
    liveCode: new Set(),
    migrationCode: new Set(),
    branchSeen: new Map(),
    branchCode: new Map(),
  };
}

export function createHandlerState(options: SiteHandlerOptions): HandlerState {
  const {
    store,
    site = 'local',
    channel = 'live',
    authToken = null,
    defaultBranch = DEFAULT_BRANCH,
    siteHeader = null,
    access = null,
    responseCache = null,
    readers = null,
    readerGrants = null,
    assetStreams = null,
    streamLengthHeader = false,
    readLimits = null,
    slices = null,
    liveUrl = null,
    discovery = null,
    log = logToStderr,
  } = options;
  const layout = CHANNELS[channel];
  if (!layout) throw new TypeError(`Unknown channel ${channel}`);
  assertLiveOnlyOptions(options, channel);
  const defaultProblem = branchNameProblem(defaultBranch);
  if (defaultProblem) {
    throw new TypeError(`Invalid default branch ${JSON.stringify(defaultBranch)}: ${defaultProblem}`);
  }
  const committed = new Set<string>();
  // Without limits one walk learns media and code together. With them a code file's walk reads no
  // content release, so the two walks keep separate places.
  const liveCommitted = channel === 'live' && !readLimits ? committed : new Set<string>();
  const records = createRecordCache(readLimits?.recordCacheBytes);
  return {
    site,
    channel,
    layout,
    authToken,
    defaultLabel: branchLabel(defaultBranch),
    siteHeader,
    access,
    responseCache,
    readers,
    grants: readerGrants === null ? null : { verify: readerGrants, logRefusal: createRefusalLog(log) },
    assetStreams,
    streamLengthHeader,
    slices,
    liveUrl: liveUrlOrigin(liveUrl),
    discovery: discoveryFactsOf(discovery, liveUrl),
    limits: readLimits,
    settingsLevel: listenerReaderLevel(responseCache !== null),
    log,
    reader: createRawReader(store),
    // Bounded, with limits or without, by the memory the parsed records hold: see bounded-map.ts.
    records,
    boundedRedirectReads: !!(store.getStream || store.readBounded),
    redirectTables: redirectTables(store, records, channel === 'preview' ? 'preview/' : ''),
    bodies: new BoundedMap<Buffer>(readLimits?.bodyCacheBytes ?? BODY_CACHE_BYTES, (body) => body.length),
    readsInProgress: new Map(),
    descriptorProblems: new Set(),
    refusedSitemap: null,
    indexCache: createRecordCache(readLimits?.indexCacheBytes),
    committed,
    liveCommitted,
    ...noEvidence(),
    cacheTargets: new WeakMap(),
    closedResponses: new WeakSet(),
    accessConfigs: new Map(),
    siteConfigs: new WeakMap(),
    objectHead: objectHeadOf(options),
    assetSizes: new BoundedMap<number>(ASSET_SIZE_ENTRIES, () => 1),
    assetReads: new Map(),
  };
}
