// The live/preview listeners' view of a project's sites, shared by `foliwake serve` (src/cli/process/serve.ts)
// and `foliwake server` (src/server/one-port/): each site's store, hosts and preview credential, and how
// the listeners follow a server's site store without a restart.
import { type OriginSite, type SitesOrigin, storeAssetStreams } from '@foliwake/origin/server';

import type { Channel } from '../publish/records.js';
import type { CredentialedSite, ProjectConfig, Site } from '../sites/config.js';
import { orgHostLabelOf } from '../sites/org.js';
import type { Store } from '../store/types.js';

/** Ends each refusal of a new list of sites. */
const PREVIOUS_STAY = 'the previous sites stay.';

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function withoutCredentials({ id, missingCredentials }: Pick<Site, 'id' | 'missingCredentials'>): string {
  const names = missingCredentials.join(', ');
  return `Sites: ${id} is not served: its storage credential variable(s) ${names} are not set in this process.`;
}

export type ServedSite = OriginSite & { previewToken: string | null };

/** Stores by site, kept across reloads: an unchanged site keeps its store object, so the origin keeps its handler. */
export function storeCache(openStore: (config: CredentialedSite['store']) => Store) {
  const stores = new Map<string, { key: string; store: Store }>();
  return (site: CredentialedSite): Store => {
    const key = JSON.stringify(site.store);
    const known = stores.get(site.id);
    if (known?.key === key) return known.store;
    const store = openStore(site.store);
    stores.set(site.id, { key, store });
    return store;
  };
}

// What the site's `/.well-known/foliwake.json` names (docs/contracts/discovery.md): public addresses only.
function discoveryOf(site: CredentialedSite): NonNullable<OriginSite['discovery']> {
  // A site record without image settings (older or partial) has no CDN.
  const mediaCdn = site.imageResize?.by === 'cdn' ? site.imageResize.cdnBase : null;
  return { liveUrl: site.liveUrl, previewUrl: site.previewUrl, mediaCdn };
}

/**
 * Who gets the closed blocks of a site: readers whom its provider confirms (FOLIWAKE_READERS), and application servers
 * with a grant (FOLIWAKE_READER_KEYS).
 */
export type SiteReading = Pick<OriginSite, 'readers' | 'readerGrants'>;

/**
 * For the live listener of `foliwake server` only. `slices`: large indexed files are offered in slices too
 * (FOLIWAKE_SLICES). `reading`: who gets the closed blocks.
 */
export function servedSite(
  site: CredentialedSite,
  store: Store,
  slices: OriginSite['slices'] = null,
  { readers = null, readerGrants = null }: SiteReading = {},
): ServedSite {
  const { branchHostDomain } = site;
  const branchHosts = branchHostDomain ? { branchHostDomain, org: orgHostLabelOf(site) } : {};
  // The live listener names each page's canonical address under the site's public live address.
  const canonical = site.liveUrl ? { liveUrl: site.liveUrl } : {};
  // Code and media are streamed from the store, and one byte range is honoured, on live and preview.
  const assetStreams = storeAssetStreams(store);
  return {
    id: site.id,
    store,
    assetStreams,
    slices,
    readers,
    readerGrants,
    liveHosts: site.liveHosts,
    previewBaseHost: site.previewBaseHost,
    previewToken: site.previewToken,
    defaultBranch: site.defaultBranch,
    storageTarget: site.storageTarget,
    ...branchHosts,
    ...canonical,
    discovery: discoveryOf(site),
  };
}

/** The sites as one channel's listener gets them: the preview credential goes to the preview listener only. */
export const forChannel = (sites: readonly ServedSite[], channel: Channel): OriginSite[] =>
  sites.map(({ previewToken, ...site }) => ({
    ...site,
    authToken: channel === 'preview' ? (previewToken ?? null) : null,
  }));

/** Every listener's rules first, then the swap: a list one of them refuses changes none of them. */
export function replaceOnEveryListener(
  servers: ReadonlyArray<{ channel: Channel; server: Pick<SitesOrigin, 'checkSites' | 'replaceSites'> }>,
  served: readonly ServedSite[],
): void {
  for (const { channel, server } of servers) server.checkSites(forChannel(served, channel));
  for (const { channel, server } of servers) server.replaceSites(forChannel(served, channel));
}

/**
 * Each change of the server's site store: the sites whose credentials are set are served; one refused
 * list keeps the last one. `onServed` gets the configuration that is served now. Resolves to stop.
 */
export async function followStoredSites({
  project,
  servers,
  storeOf,
  log,
  slices = null,
  readingOf = () => ({}),
  onServed = () => {},
  prepare = async (next) => next,
}: {
  project: ProjectConfig;
  servers: ReadonlyArray<{ channel: Channel; server: SitesOrigin }>;
  storeOf: (site: CredentialedSite) => Store;
  log: { info: (line: string) => void; error: (line: string) => void };
  slices?: OriginSite['slices'];
  /** Who reads the closed blocks of a site; when it throws, the new list is not served. */
  readingOf?: (siteId: string) => SiteReading;
  onServed?: (project: ProjectConfig) => void;
  /** Completes a loaded configuration before it is served (the one-port server's derived preview tokens). */
  prepare?: (project: ProjectConfig) => Promise<ProjectConfig>;
}): Promise<() => void> {
  const { watchStoredSites } = await import('../sites/watch.js');
  let queue = Promise.resolve();
  return watchStoredSites({
    project,
    onChange(loaded) {
      queue = queue
        .then(() => prepare(loaded))
        .then(serve, (error: unknown) =>
          log.error(`Sites: revision ${loaded.sitesRevision} is not served (${messageOf(error)}); ${PREVIOUS_STAY}`),
        );
    },
    onError(error) {
      log.error(`Sites: the database could not be read again (${messageOf(error)}); ${PREVIOUS_STAY}`);
    },
  });
  function serve(next: ProjectConfig): void {
    const ready = [...next.sites.values()].filter((site): site is CredentialedSite => {
      if (site.store === null) return false; // a local project entry: never on a server's listeners
      if (site.missingCredentials.length === 0) return true;
      log.error(withoutCredentials(site));
      return false;
    });
    const servedOf = (site: Site & CredentialedSite) => servedSite(site, storeOf(site), slices, readingOf(site.id));
    try {
      const served = ready.map(servedOf);
      replaceOnEveryListener(servers, served);
      onServed(next);
      log.info(
        `Sites: now serving revision ${next.sitesRevision}: ${served.map((site) => site.id).join(', ') || 'no sites'}`,
      );
    } catch (error) {
      log.error(`Sites: revision ${next.sitesRevision} is not served (${messageOf(error)}); ${PREVIOUS_STAY}`);
    }
  }
}
