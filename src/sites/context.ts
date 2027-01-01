// Site context.
//
// One context per configured site: its own store (one bucket per site), its
// own publisher database and branch manager (both on site.dbPath), its own
// code checkout and content directory. Nothing mutable is shared between
// contexts, so an operation on one site can only read and write that site's
// bucket and state directory.
//
//   const ctx = await createSiteContext(site, { purger });
//   await ctx.checkBinding({ intent: 'init' | 'use' | 'adopt' });
//   const publisher = await ctx.openPublisher({ onProgress });
//   const branches = await ctx.openBranches();
//   await ctx.adopt({ requestedBy });
//   ctx.close();
import { type BranchManager, type BranchManagerOptions, createBranchManager } from '../branches/index.js';
import { type Publisher, type PublisherOptions, type Purger, createPublisher } from '../publish/index.js';
import { siteAssets } from '../catalog/index.js';
import { siteReading } from '../collections/reading.js';
import { phase } from '../observability/timings.js';
import { openStore, ensureBucket } from '../store/index.js';
import type { Store } from '../store/types.js';
import {
  type AdoptResult,
  type BindingIntent,
  type BindingReport,
  type BindingSummary,
  type StoreBindingRecord,
  adoptSite,
  checkBinding,
  describeBinding,
  readSiteBinding,
  SiteBindingError,
} from './binding.js';
import type { CredentialedSite } from './config.js';
import { redirectDelivery, redirectInventoryWarning, settingsDelivery } from './redirect-delivery.js';
import { guardStateBinding } from './binding-guard.js';
import { type RepositoryIdentity, verifyRepositoryBinding } from './repository.js';

export { SiteBindingError, readSiteBinding } from './binding.js';

/**
 * `store` replaces the S3 store built from site.store (tests: memory store).
 * The bucket must exist unless `create: true` (only `init` creates it);
 * `ensure: false` skips even that check.
 */
export interface SiteContextOptions {
  /** null: no cache is configured (see PublisherOptions.purger); omitted: the publisher's default. */
  purger?: Purger | null;
  store?: Store;
  now?: () => Date;
  ensure?: boolean;
  create?: boolean;
}

/** openPublisher(): publisher options on top of the site's own (`rest` is passed through last). */
export interface OpenPublisherOptions extends PublisherOptions {
  /** false: read-only use (status), or `init` after checkBinding({ intent: 'init' }). */
  requireBinding?: boolean;
  /**
   * W2: a report THIS context's checkBinding({ intent: 'use' }) returned within
   * CHECKED_BINDING_MAX_AGE_MS. It stands for the binding check of this
   * publisher instead of a second identical check. Any other value (another
   * context's report, an `init`/`adopt` report, an old one, a copy) is ignored
   * and the binding is checked again.
   */
  checkedBinding?: BindingReport;
}

/** How long a context's own binding check may stand for openPublisher()'s (the probe runs in between). */
export const CHECKED_BINDING_MAX_AGE_MS = 120_000;

/** openBranches(): branch manager options on top of the site's own. */
export interface OpenBranchesOptions extends BranchManagerOptions {
  requireBinding?: boolean;
}

/** One site's store, state and checkout (createSiteContext()). */
export interface SiteContext {
  readonly site: CredentialedSite;
  readonly store: Store;
  /** The verified repository binding, once verifyRepository() ran. */
  readonly repository: RepositoryIdentity | null;
  verifyRepository(): Promise<RepositoryIdentity>;
  checkBinding(options?: { intent?: BindingIntent }): Promise<BindingReport>;
  describeBinding(): Promise<BindingSummary>;
  readSiteBinding(): Promise<StoreBindingRecord | null>;
  openPublisher(options?: OpenPublisherOptions): Promise<Publisher>;
  openBranches(options?: OpenBranchesOptions): Promise<BranchManager>;
  adopt(options?: { requestedBy?: string | null }): Promise<AdoptResult>;
  close(): void;
}

/** The publisher settings a site's own configuration gives (openPublisher adds the call's own). */
function publisherSettingsOf(site: CredentialedSite, store: Store): PublisherOptions {
  return {
    store,
    dbPath: site.dbPath,
    cwd: site.codeRoot,
    contentRoot: site.contentRoot,
    sourcePlugins: site.sources.map((source) => source.plugin),
    site: site.id,
    settleDelayMs: site.settleDelayMs,
    ...(site.lockWaitMs ? { lockWaitMs: site.lockWaitMs } : {}),
    // The origin of the sitemap's addresses, pinned per operation by the publisher.
    ...(site.liveUrl ? { liveUrl: site.liveUrl } : {}),
    // Who resizes images (site setting `media`, src/media/resize.ts).
    imageResize: site.imageResize,
    // How browsers load content images (site setting `media.loading`).
    imageLoading: site.imageLoading,
    // Data files in releases, their limits (site setting `files`) and the installation's ceilings; absent: none.
    ...publishFileOptions(site),
    // The site's media catalog, read at the first `asset:` reference of a preparation.
    assets: siteAssets(site, store),
    settingsDelivery: settingsDelivery(site),
    deliveryCeiling: site.deliveryCeiling ?? null,
  };
}

/**
 * The data setting, the installation's file ceilings and the collection tables a publisher gets; each only where the
 * site has it. With the setting `collections`, previews read the tables of the site's sources (structured-content.md).
 */
function publishFileOptions(site: CredentialedSite) {
  const data = site.data ? { data: site.data } : {};
  const collections = site.collections ? { collections: siteReading(site) } : {};
  const ceilings = site.fileCeilings ? { fileCeilings: site.fileCeilings } : {};
  const redirects = {
    tables: siteReading(site),
    supportsFormat: redirectDelivery(site),
    warning: (channel: 'live' | 'preview') => redirectInventoryWarning(site, channel),
  };
  return { ...data, ...ceilings, ...collections, redirects };
}

/** The branch manager settings of a site; every mutating call checks the binding inside the lease. */
function branchSettingsOf(site: CredentialedSite, store: Store, now: () => Date): BranchManagerOptions {
  const lockWait = site.lockWaitMs ? { lockWaitMs: site.lockWaitMs } : {};
  const writeGuard = () => guardStateBinding(site);
  const { dbPath, defaultBranch } = site;
  return { store, dbPath, defaultBranch, now, ...lockWait, writeGuard, settingsDelivery: settingsDelivery(site) };
}

function closeResources(opened: Array<{ close(): void }>) {
  while (opened.length) {
    const resource = opened.pop(); // defined: the array is not empty
    try {
      resource?.close();
    } catch {
      // already closed by its owner
    }
  }
}

/** `site`: a Site from selectSite() (src/sites/config.ts), so its credentials are present. */
export async function createSiteContext(
  site: CredentialedSite,
  { purger, store: injected, now = () => new Date(), ensure = true, create = false }: SiteContextOptions = {},
): Promise<SiteContext> {
  if (!site || typeof site.id !== 'string' || !site.storageTarget || !site.stateDir || !site.dbPath) {
    throw new TypeError('createSiteContext: `site` must be a Site from selectSite()');
  }
  const store = injected ?? openStore(site.store);
  if (!injected && ensure) await phase('store.bucket', () => ensureBucket(store, { create }));

  const opened: Array<{ close(): void }> = [];
  // Reports this context's own 'use' checks produced, with the time they completed (W2).
  const checked = new WeakMap<BindingReport, number>();
  let repository: RepositoryIdentity | null = null;
  let closed = false;

  const assertOpen = () => {
    if (closed) throw new Error(`site context "${site.id}" is closed`);
  };

  async function verifyRepository(): Promise<RepositoryIdentity> {
    repository = await verifyRepositoryBinding({ codeRoot: site.codeRoot, repository: site.repository });
    return repository;
  }

  async function check({ intent = 'use' }: { intent?: BindingIntent } = {}): Promise<BindingReport> {
    assertOpen();
    // init writes the bindings and then captures code: a wrong checkout must be
    // refused before anything is written.
    if (intent === 'init') await verifyRepository();
    const report = await checkBinding({ store, site, intent, now });
    if (intent === 'use') checked.set(report, Date.now());
    return report;
  }

  // A report of this context's own successful 'use' check, recent enough to stand for another one.
  function stillChecked(report: BindingReport | undefined): boolean {
    if (!report) return false;
    const at = checked.get(report);
    return at !== undefined && Date.now() - at <= CHECKED_BINDING_MAX_AGE_MS;
  }

  // `requireBinding: false` is for read-only use (status) and for `init`
  // after checkBinding({ intent: 'init' }) has created the bindings.
  async function openPublisher(request: OpenPublisherOptions = {}): Promise<Publisher> {
    const { onProgress, purger: override, requireBinding = true, checkedBinding, ...rest } = request;
    assertOpen();
    if (requireBinding && !stillChecked(checkedBinding))
      await phase('store.binding.recheck', () => check({ intent: 'use' }));
    const activePurger = override !== undefined ? override : purger;
    // The checkout is verified lazily, only by operations that capture code (init, prepareCode). Every
    // mutating call checks the binding again inside the state lease (binding-guard.ts).
    const own = { onProgress, now, repository: verifyRepository, writeGuard: () => guardStateBinding(site) };
    const cache = activePurger !== undefined ? { purger: activePurger } : {};
    const options = { ...publisherSettingsOf(site, store), ...own, ...cache, ...rest };
    const publisher = await phase('publisher.create', () => createPublisher(options));
    opened.push(publisher);
    return publisher;
  }

  async function openBranches({ requireBinding = true, ...rest }: OpenBranchesOptions = {}): Promise<BranchManager> {
    assertOpen();
    if (requireBinding) await check({ intent: 'use' });
    const branches = await createBranchManager({ ...branchSettingsOf(site, store, now), ...rest });
    opened.push(branches);
    return branches;
  }

  async function adopt({ requestedBy = null }: { requestedBy?: string | null } = {}): Promise<AdoptResult> {
    assertOpen();
    return adoptSite({ store, site, requestedBy, now });
  }

  function close(): void {
    if (closed) return;
    closed = true;
    closeResources(opened);
  }

  return {
    site,
    store,
    get repository() {
      return repository;
    },
    verifyRepository,
    checkBinding: check,
    describeBinding: () => describeBinding({ store, site }),
    readSiteBinding: () => readSiteBinding(store),
    openPublisher,
    openBranches,
    adopt,
    close,
  };
}

export function isSiteBindingError(error: unknown): error is SiteBindingError {
  return error instanceof SiteBindingError;
}
