// The media catalog of a configured site as its syncs, previews and checks read it (./page-assets.ts). They act for the
// site, which may use its own files (docs/contracts/media-catalog.md §9); the store is opened at the first reference, so
// a site whose pages name no item reads nothing more.
import { DEFAULT_LIMITS } from '../media/index.js';
import { imageLimitsOf } from '../files/size-limits.js';
import { checkBinding } from '../sites/binding.js';
import type { CredentialedSite } from '../sites/config.js';
import { DEFAULT_ORG } from '../sites/org.js';
import { type SnapshotId, readManifest } from '../sources/snapshots.js';
import { openStoreToRead } from '../store/index.js';
import type { Store } from '../store/types.js';
import type { AssetCatalog, CheckedAssetsOptions, FrozenNames } from './page-assets.js';
import { openSiteCatalog } from './site-catalog.js';

type SiteOfCatalog = Pick<CredentialedSite, 'id' | 'org' | 'storageTarget' | 'stateDir' | 'dbPath' | 'lockWaitMs'>;

const catalogIn = (site: SiteOfCatalog, store: Store) =>
  openSiteCatalog({
    org: site.org ?? DEFAULT_ORG,
    id: site.id,
    store,
    storageTarget: site.storageTarget,
    stateDir: site.stateDir,
    dbPath: site.dbPath,
    lockWaitMs: site.lockWaitMs,
  });

/** The site's store to read the catalog in, once it is known to be the site's. */
async function boundStore(site: CredentialedSite): Promise<Store> {
  const store = openStoreToRead(site.store);
  await checkBinding({ store, site, intent: 'use' });
  return store;
}

/** The catalog cannot be read now. The message holds a code and nothing a store or a setting said. */
export class CatalogUnreadable extends Error {}

const codeIn = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? ` (${code})` : '';
};

/** Reads through `open`; whatever fails on the way is told in one sanitized way. */
async function readWith(open: () => Promise<AssetCatalog>) {
  try {
    return await (await open()).read();
  } catch (error) {
    throw new CatalogUnreadable(`The media catalog of this site cannot be read now${codeIn(error)}.`);
  }
}

/** The catalog of `site`, its store opened and checked at the first read. */
export const siteAssetCatalog = (site: CredentialedSite): AssetCatalog => ({
  read: () => readWith(async () => catalogIn(site, await boundStore(site))),
});

/** What a sync of `site` is told about its catalog (part of SyncOptions); nothing when its keys are missing. */
export function assetSyncOptions(site: CredentialedSite): { assets?: Omit<CheckedAssetsOptions, 'before'> } {
  if (site.missingCredentials.length > 0) return {};
  return { assets: { catalog: siteAssetCatalog(site), maxBytes: imageLimitOf(site), suggest: true } };
}

/** The largest image the site takes, in bytes. */
export const imageLimitOf = (site: Pick<CredentialedSite, 'data'>): number =>
  imageLimitsOf(site.data).maxBytes ?? DEFAULT_LIMITS.maxBytes;

/** The snapshots an operation pinned its pages with, by source; null: none. */
type PinnedSnapshots = Readonly<Record<string, { snapshot: string }>>;

/** How a publisher reads the catalog: once per preparation. */
export interface AssetReading {
  catalog: AssetCatalog;
  /** The site's limit of an image, in bytes. */
  maxBytes: number;
  /** The items the references of a preparation's pages mean. `sourceRoots`: the sources of a combined root. */
  names(pinned: PinnedSnapshots | null, sourceRoots: readonly string[] | null): FrozenNames;
}

/** The source a page of a pinned content root is from; null: not from a snapshot. */
function ownerOf(source: string, pinned: PinnedSnapshots, sourceRoots: readonly string[] | null): string | null {
  const owner = sourceRoots === null ? Object.keys(pinned)[0] : sourceRoots.find((id) => source.startsWith(`${id}/`));
  return owner !== undefined && Object.hasOwn(pinned, owner) ? owner : null;
}

export function siteAssets(site: SiteOfCatalog & Pick<CredentialedSite, 'data'>, store: Store): AssetReading {
  return {
    catalog: { read: () => readWith(async () => catalogIn(site, store)) },
    maxBytes: imageLimitOf(site),
    names(pinned, sourceRoots) {
      const read = new Map<string, ReturnType<FrozenNames>>();
      return (source) => {
        const owner = pinned === null ? null : ownerOf(source, pinned, sourceRoots);
        if (owner === null) return Promise.resolve(null);
        const known = read.get(owner) ?? frozenOf(site, owner, pinned![owner]!.snapshot);
        read.set(owner, known);
        return known;
      };
    },
  };
}

const frozenOf = async (site: SiteOfCatalog, source: string, snapshot: string) =>
  (await readManifest(site, source, snapshot as SnapshotId)).assets ?? {};
