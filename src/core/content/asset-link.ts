// Who answers about the media catalog items the pages of a workspace name (`content.validate`): the site's own catalog
// where its storage is at hand, on a server as in a local project; else the server the runtime names.
import {
  type AssetLink,
  heldByOriginal,
  imageLimitOf,
  openOriginal,
  ownAssets,
  siteAssetCatalog,
  storedOriginals,
} from '../../catalog/index.js';
import type { Site } from '../../sites/config.js';
import { hasUsableStorage } from '../../sites/local-project.js';
import { openStoreToRead } from '../../store/index.js';
import type { CoreRuntime } from '../runtime.js';

const NO_STORAGE: AssetLink = {
  kind: 'unasked',
  why: 'Pictures named `asset:…` cannot be looked up: the storage of this site is not at hand.',
  fix: 'Give the site its storage and keys.',
};

/** `suggest`: whether the names of other items may be told. */
export async function assetLinkOf(
  runtime: Pick<CoreRuntime, 'assetLink'>,
  site: Site,
  suggest: boolean,
): Promise<AssetLink> {
  if (hasUsableStorage(site)) return { kind: 'server', server: siteAssetServer(site, suggest) };
  return runtime.assetLink?.(site) ?? NO_STORAGE;
}

type SiteWithStorage = Parameters<typeof siteAssetCatalog>[0];

export function siteAssetServer(site: SiteWithStorage, suggest: boolean) {
  const store = openStoreToRead(site.store);
  return ownAssets({
    site: site.id,
    catalog: siteAssetCatalog(site),
    original: storedOriginals(store, undefined),
    pieces: (version, reading) => openOriginal(store, version, reading),
    held: (version) => heldByOriginal(store, version),
    maxBytes: imageLimitOf(site),
    suggest,
  });
}
