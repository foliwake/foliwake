// The binding of a page that names items of the media catalog (docs/contracts/media-catalog.md §7.1): the versions it
// was built with, and its uses record `asset-uses/1`, uploaded with the page. The record, its key and the digest over
// every domain are those of the shared bindings module (src/bindings/).
import { usesUpload } from '../bindings/store.js';
import type { PageEvidence } from '../bindings/evidence.js';
import type { AssetVersion, PageAssetUse } from '../content/page-assets.js';
import { type Digest, canonicalBytes, digestBytes } from '../shared/canonical.js';

export const ASSET_USES_SCHEMA = 'asset-uses/1';

/** `metadata.assets` of a content entry. */
export interface AssetBinding {
  versions: Record<string, AssetVersion>;
  uses: Digest;
}

export interface BoundAssetPage {
  binding: AssetBinding;
  upload: ReturnType<typeof usesUpload>;
  /** What the preview was built with: the versions themselves, which a review compares. */
  evidence: Pick<PageEvidence, 'assets'>;
}

export function assetBinding({ uses, versions }: Pick<PageAssetUse, 'uses' | 'versions'>): BoundAssetPage {
  const record = canonicalBytes({ schema: ASSET_USES_SCHEMA, uses });
  const evidence = Object.entries(versions).map(([name, version]) => [name, { version: { ...version } }]);
  return {
    binding: { versions, uses: digestBytes(record) },
    upload: usesUpload('assets', record),
    evidence: { assets: Object.fromEntries(evidence) },
  };
}
