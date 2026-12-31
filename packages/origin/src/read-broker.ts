// The read broker: holds the store credential so the delivery code does not. Delivery asks for one
// object and says which route it is serving; the broker decides for itself from the live release.
//
//   public objects     the live pointer, release records of any age, code files, media, index pieces
//   route objects      a page body, an index, a sitemap: must belong to the route in the live release,
//                      and a closed route needs a service token the broker verifies itself
//   downloads          `media/<sha256>.fwdl`: only once the committed live history lists it (broker-downloads.ts),
//                      and only as a stream: such a file may have any size, so read() never takes one
//   everything else    refused: preview, drafts, anything unknown
//
// Other media are `media/<sha256>.<ext>` by shape alone: the broker does not check which release lists one. A file
// uploaded for a publish that never committed, and since the no-copy change (contract §2) a file stored only
// for a preview, is therefore readable here by its hash. Public delivery still serves only files a committed
// live release lists (delivery's eligibility check, contract §2.1).
//
// Eligibility index pieces are public by their shape alone and read whole, never as assets. Their key class and
// ceiling come from eligibility-broker.ts: the broker refuses a piece over that ceiling by the size the store
// reports, before any byte.
//
// What this guarantees: new reads from the store are limited as above, also when delivery has a bug or
// is compromised. It does not cover what delivery already holds or has cached, and a compromised
// delivery can replay a token it sees until it expires. Release records list closed pages' titles and
// body digests, not bodies. A read that overlaps a publication can be refused: the page answers 503 once.
import type { CompiledGlob } from '@foliwake/release-formats/query';
import { brokerAccess, brokerRedirects } from './broker-redirects.js';
import type { RedirectLookup } from './redirect-lookup.js';
import { isDownloadOnly, isNeverHeldWhole } from '@foliwake/release-formats/download-only';
import { digestBytes } from '@foliwake/versioned-repository/canonical';
import {
  type GetResult,
  type HeadResult,
  type Store,
  type StreamResult,
  cancelQuietly,
  readBounded,
} from '@foliwake/versioned-repository/store';
import type { BrokerRefusal, BrokerStreamResult } from './broker-answers.js';
import { liveDownloads } from './broker-downloads.js';
import { ReadRefused, brokerRecords } from './broker-records.js';
import { brokerSitemap } from './broker-sitemap.js';
import { INDEX_PIECES } from './eligibility-broker.js';
import { signalledGet, withReadSignal } from './broker-signals.js';
import { type ReadLimits, createBoundedStore, wholeObjectOf } from './read-limits.js';
import { plainPagePath, routeIsOpen, sitemapTargetOf } from './route-access.js';
import type { ServiceTokenVerifier } from './service-token.js';
import { type BrokerPages, brokerChrome, hashOf, isChromeBodyOf } from './broker-chrome.js';
import type { SitemapFilesEntry } from '@foliwake/versioned-repository/foliwake-records';

/** What delivery is serving when it asks. */
export interface ReadGrant {
  path: string;
  token: string | null;
}

export { WORKER_READ_LIMITS } from './read-limits.js';
export { answerStream } from './broker-frames.js';
export { BROKER_CONTRACT, brokerEntrypoint } from './broker-entrypoint.js';

export { ReadRefused } from './broker-records.js';

export interface ReadBroker {
  redirect: RedirectLookup;
  /** The whole object in memory. A file that is only downloaded is refused, listed or not: it is streamed. */
  read(key: string, grant: ReadGrant | null): Promise<GetResult>;
  /**
   * The same decision as read(), with the bytes as a stream, so that the broker holds none of them. A file that is
   * only downloaded is sent here, once live history lists it. A refusal
   * is a value here (broker-answers.ts), so that it crosses RPC as one; `signal` ends the store's request.
   */
  readStream(key: string, grant: ReadGrant | null, options?: { signal?: AbortSignal }): Promise<BrokerStreamResult>;
  /** A code or media file's facts, for anyone; of a download, only once live history lists it. */
  headAsset(key: string): Promise<HeadResult>;
  /** The same file's bytes as a stream, for the same callers. `range`: an RFC 9110 `bytes=` value. */
  openAsset(key: string, range?: string): Promise<StreamResult>;
}

/** What the broker needs of a store to stream assets. A store without it can only be read whole. */
type BrokerStore = Pick<Store, 'get'> & {
  head?(key: string): Promise<HeadResult>;
  getStream?: Store['getStream'];
  readBounded?: Store['readBounded'];
};

interface SiteRelease {
  code_release: string;
  content_release: string;
  indexes?: Record<string, { digest: string }>;
  sitemap?: { digest: string; target?: string } | null;
  sitemap_files?: SitemapFilesEntry;
}

type PageEntries = BrokerPages;

type StoreObject =
  | { kind: 'public' }
  | { kind: 'download' }
  | { kind: 'page-body' | 'index' | 'sitemap' | 'sitemap-manifest'; hash: string }
  | { kind: 'unknown' };

const RELEASE_ID = '[0-9a-f]{32,64}';

const PUBLIC_KEYS: readonly RegExp[] = [
  /^refs\/live\.json$/,
  new RegExp(`^site-releases/sr_${RELEASE_ID}\\.json$`),
  new RegExp(`^content-releases/cr_${RELEASE_ID}\\.json$`),
  new RegExp(`^code-releases/cd_${RELEASE_ID}\\.json$`),
  new RegExp(`^code/cd_${RELEASE_ID}/[^?#]+$`),
  /^media\/[0-9a-f]{64}\.[a-z0-9]+$/,
  INDEX_PIECES.pattern,
];

const ROUTE_KEYS = [
  { kind: 'page-body', pattern: /^blobs\/sha256\/([0-9a-f]{64})$/ },
  { kind: 'index', pattern: /^indexes\/sha256\/([0-9a-f]{64})$/ },
  { kind: 'sitemap', pattern: /^sitemaps\/sha256\/([0-9a-f]{64})$/ },
  { kind: 'sitemap-manifest', pattern: /^sitemap-manifests\/sha256\/([0-9a-f]{64})$/ },
] as const;

/** A key that could mean something else once a store normalizes it: `..`, `.`, empty segments, escapes. */
function isUnsafeKey(key: string): boolean {
  const segments = key.split('/');
  const hasDotOrEmptySegment = segments.some((segment) => segment === '' || segment === '.' || segment === '..');
  const hasEscapeOrBackslash = /[%\\\0]/.test(key);
  return hasDotOrEmptySegment || hasEscapeOrBackslash;
}

/** What a store key holds, judged by its shape alone. */
function classifyKey(key: string, sitemaps: boolean): StoreObject {
  if (isUnsafeKey(key)) return { kind: 'unknown' };
  const isPublic = PUBLIC_KEYS.some((pattern) => pattern.test(key));
  if (isPublic) return { kind: isDownloadOnly(key) ? 'download' : 'public' };
  for (const { kind, pattern } of ROUTE_KEYS) {
    const match = pattern.exec(key);
    const isOff = kind === 'sitemap-manifest' && !sitemaps;
    if (match && !isOff) return { kind, hash: match[1] };
  }
  return { kind: 'unknown' };
}

/** The most bytes an object at this key may have, when its shape sets a limit: an index piece's. */
function ceilingOfKey(key: string): number | null {
  return INDEX_PIECES.pattern.test(key) ? INDEX_PIECES.maxBytes : null;
}

function overCeiling(key: string, size: number, ceiling: number): ReadRefused {
  return new ReadRefused(`read of ${key} refused: ${size} bytes, over the ${ceiling} an object of its kind may have`);
}

/** The stream, when its key sets no limit or the size the store reports is within it; else cancelled unread. */
function streamWithinCeiling(key: string, opened: StreamResult): BrokerStreamResult {
  const ceiling = ceilingOfKey(key);
  if (ceiling === null || opened.status !== 'ok' || opened.size <= ceiling) return opened;
  void cancelQuietly(opened.stream); // not awaited: a cancellation that never ends must not hold the refusal
  return { status: 'too_large', size: opened.size };
}

/** A decision refusing a read: why, and the message read() throws it with. */
type Refusal = Extract<BrokerRefusal, { status: 'refused' }> & { message: string };

function refusal(why: Refusal['why'], message: string): Refusal {
  return { status: 'refused', why, message };
}

/** Throws a refusal as read() does. */
function throwRefusal(refused: Refusal | null): void {
  if (refused) throw new ReadRefused(refused.message);
}

/** A refusal as readStream() answers it: a value, without the message. */
const refusalValue = ({ status, why }: Refusal): BrokerRefusal => ({ status, why });

/** readStream(): a refusal as its value; else the store's stream, within its key's ceiling. */
async function streamUnlessRefused(
  store: BrokerStore,
  key: string,
  refused: Refusal | null,
  signal: AbortSignal | undefined,
): Promise<BrokerStreamResult> {
  if (refused) return refusalValue(refused);
  if (!store.getStream) throw new ReadRefused('this store cannot stream');
  return streamWithinCeiling(key, await store.getStream(key, { signal }));
}

/** A download or a video is never held whole: refused before anything is read, whatever live lists. */
function refusalOfWholeRead(key: string): Refusal | null {
  if (!isNeverHeldWhole(key)) return null;
  const what = isDownloadOnly(key) ? 'a download' : 'a video';
  return refusal('class', `read of ${key} refused: ${what} is streamed, never read whole`);
}

/** The whole object; under its key's limit, refused by its size before any of its bytes are read. */
async function readWithinCeiling(store: BrokerStore, key: string): Promise<GetResult> {
  const ceiling = ceilingOfKey(key);
  if (ceiling === null) return store.get(key);
  const read = await readBounded(store, key, ceiling);
  return wholeObjectOf(read, (size) => overCeiling(key, size, ceiling));
}

/**
 * The page a route serves: `/x` for `/x.plain.html`, and `/` for `/index.plain.html` when no `/index`
 * page exists.
 */
function pageOfRoute(route: string, pages: PageEntries): string {
  const plainPage = plainPagePath(route);
  if (plainPage === null) return route;
  const namesRootPage = plainPage === '/index' && !Object.hasOwn(pages, '/index');
  return namesRootPage ? '/' : plainPage;
}

/** The rows of an index object, or null when it is missing or replaced: such an index is not open. */
async function readIndexRows(store: Pick<Store, 'get'>, digest: string): Promise<string[][] | null> {
  const file = await store.get(`indexes/sha256/${hashOf(digest)}`);
  if (file.status !== 'ok' || digestBytes(file.body) !== digest) return null;
  const index = JSON.parse(file.body.toString('utf8')) as { rows: string[][] };
  return index.rows;
}

export interface ReadBrokerOptions {
  store: BrokerStore;
  site: string;
  verifyToken: ServiceTokenVerifier;
  limits?: ReadLimits | null;
  emergencyDeny?: readonly CompiledGlob[];
  /** As OriginOptions.sitemaps, for the delivery it reads for. */
  sitemaps?: boolean;
}

export function createReadBroker({
  store,
  site,
  verifyToken,
  limits = null,
  emergencyDeny = [],
  sitemaps = false,
}: ReadBrokerOptions): ReadBroker {
  // Everything the broker itself must look at is bounded by the limits. Only a store that streams can
  // tell an object's size before reading it (a store with its own bounded read answers that read itself).
  // Each read made for a request carries that request's signal (broker-signals.ts).
  const readsToInspect: Pick<Store, 'get'> = signalledGet(
    limits && store.getStream ? createBoundedStore(store, limits.maxObjectBytes) : store,
  );
  const records = brokerRecords(readsToInspect, limits, store);
  const { readImmutable } = records;
  const isLiveDownload = liveDownloads(records, limits);

  /** The release live now. Always read from the store: this decision must not lag behind a publication. */
  async function readLiveRelease(): Promise<SiteRelease> {
    const pointer = await records.readLiveRef();
    if (pointer === null) throw new ReadRefused('refs/live.json is missing');
    return readImmutable<SiteRelease>(`site-releases/${pointer.site_release}.json`);
  }

  async function readPages(release: SiteRelease): Promise<PageEntries> {
    const key = `content-releases/${release.content_release}.json`;
    const content = await readImmutable<{ entries: PageEntries }>(key);
    return content.entries;
  }

  const readAccessRules = brokerAccess(records, readsToInspect);

  const readChrome = brokerChrome(records);
  const decideOnSitemap = brokerSitemap({ records, store: readsToInspect, emergencyDeny, isOn: sitemaps });

  function indexOfRoute(release: SiteRelease, route: string): { digest: string } | null {
    const hasIndex = release.indexes !== undefined && Object.hasOwn(release.indexes, route);
    return hasIndex ? release.indexes![route] : null;
  }

  /** Whether the object is the one the live release uses for this route. */
  async function objectBelongsToRoute(
    object: Exclude<StoreObject, { kind: 'public' | 'download' | 'unknown' }>,
    route: string,
    release: SiteRelease,
  ): Promise<boolean> {
    switch (object.kind) {
      case 'page-body': {
        const pages = await readPages(release);
        const page = pageOfRoute(route, pages);
        if (Object.hasOwn(pages, page) && hashOf(pages[page].body) === object.hash) return true;
        const reads = { pages, chrome: () => readChrome(release), accessRules: () => readAccessRules(release) };
        return isChromeBodyOf(route, page, object.hash, reads);
      }
      case 'index':
        return hashOf(indexOfRoute(release, route)?.digest) === object.hash;
      case 'sitemap-manifest':
        return false; // broker-sitemap.ts decides on it
      case 'sitemap':
        return route === sitemapTargetOf(release.sitemap) && hashOf(release.sitemap?.digest) === object.hash;
    }
  }

  /** Whether this caller may read this route: it is open, or the caller holds a valid token for it. */
  async function callerMayReadRoute(grant: ReadGrant, release: SiteRelease): Promise<boolean> {
    const index = indexOfRoute(release, grant.path);
    const isOpen = await routeIsOpen(grant.path, {
      config: await readAccessRules(release),
      index: index ? { digest: index.digest } : null,
      entries: () => readPages(release),
      indexRows: (digest) => readIndexRows(readsToInspect, digest),
    });
    if (isOpen) return true;
    return grant.token !== null && verifyToken(grant.token, { site, path: grant.path });
  }

  /** Null when this caller may read this key now; else the refusal. Throws only when a record cannot be read. */
  async function refusalOf(key: string, grant: ReadGrant | null): Promise<Refusal | null> {
    const object = classifyKey(key, sitemaps);
    if (object.kind === 'public') return null;
    if (object.kind === 'unknown') return refusal('class', `read of ${key} refused`);
    if (object.kind === 'download') {
      return (await isLiveDownload(key)) ? null : refusal('key', `read of ${key} refused: live does not list it`);
    }
    if (!grant) return refusal('key', `read of ${key} refused`);

    const release = await readLiveRelease();
    // One decision about a sitemap, and it is final: neither an older owner nor a token opens what it refuses.
    const decided = await decideOnSitemap(object, grant.path, release);
    const isOwned = decided === null && (await objectBelongsToRoute(object, grant.path, release));
    const allowed = decided ?? (isOwned && (await callerMayReadRoute(grant, release)));
    return allowed ? null : refusal('key', `read of ${key} refused for ${grant.path}`);
  }

  /** The key, if it names a code or media file anyone may read: all a stream is for. */
  async function assetKeyOrRefuse(key: string): Promise<string> {
    const { kind } = classifyKey(key, sitemaps);
    const isFile = (kind === 'public' || kind === 'download') && /^(code|media)\//.test(key);
    if (!isFile) throw new ReadRefused(`asset read of ${key} refused`);
    throwRefusal(await refusalOf(key, null));
    return key;
  }

  return {
    redirect: brokerRedirects(records, readAccessRules, readChrome, { site, verifyToken, emergencyDeny }),

    async headAsset(key) {
      if (!store.head) throw new ReadRefused('this store cannot read objects without their bytes');
      return store.head(await assetKeyOrRefuse(key));
    },

    async openAsset(key, range) {
      if (!store.getStream) throw new ReadRefused('this store cannot stream');
      return store.getStream(await assetKeyOrRefuse(key), { range });
    },

    async read(key, grant) {
      throwRefusal(refusalOfWholeRead(key) ?? (await refusalOf(key, grant)));
      return readWithinCeiling(store, key);
    },

    async readStream(key, grant, options = {}) {
      const refused = await withReadSignal(options.signal, () => refusalOf(key, grant));
      return streamUnlessRefused(store, key, refused, options.signal);
    },
  };
}
