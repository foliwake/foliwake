// The media catalog items of a preparation's pages (docs/contracts/media-catalog.md §7.4): each reference's item is
// bound to its current version once per operation, or in a reviewed publication to what the review showed. The image
// pipeline makes the variants from the private original of exactly that version, and an operation that cannot read the
// catalog or an original is refused with nothing changed.
import type { ImageExtension } from '@foliwake/release-formats/constants';

import {
  type AssetReading,
  CatalogUnreadable,
  OriginalUnavailable,
  type ReviewedAssetsOptions,
  boundAssets,
  reviewedAssets,
  storedOriginals,
} from '../catalog/index.js';
import type { AssetPlace, BoundAsset, PageAssets } from '../content/page-assets.js';
import type { MediaDescription, PublishMediaProvider } from '../media/index.js';
import type { Store } from '../store/types.js';
import type { PublishIntent } from './db.js';
import { PublishError } from './errors.js';

/** The assets of a pin, once its media provider exists (snapshot.ts). */
export type PinnedAssets = (media: PublishMediaProvider) => PageAssets;

/** What the pages of a reviewed publication showed when they were reviewed (reviewed-bindings.ts). */
export interface ReviewedAssetUses extends Omit<ReviewedAssetsOptions, 'describe'> {
  /** The digests of the uses records that were read, each checked: they are not sent again. */
  verified: readonly string[];
}

export interface PinnedAssetsInput {
  reading: AssetReading | null | undefined;
  store: Pick<Store, 'get'>;
  /** Where originals are kept between operations; absent: read from the store every time. */
  cacheDir: string | undefined;
  sourceRoots: readonly string[] | null | undefined;
}

const PREVIEW_AGAIN = 'Preview the page again. Nothing was changed.';

const refusal = (message: string, cause: unknown): PublishError =>
  new PublishError('PUBLISH_BINDING_UNAVAILABLE', `${message} ${PREVIEW_AGAIN}`, { cause });

/** A catalog that cannot be read refuses the operation; any other failure stays what it is. */
async function reading<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof CatalogUnreadable)) throw error;
    throw refusal(error.message, error);
  }
}

function describeWith(media: PublishMediaProvider, originalOf: ReturnType<typeof storedOriginals>) {
  return async ({ item, n, version }: BoundAsset, { reference }: AssetPlace): Promise<MediaDescription> => {
    const label = JSON.stringify(reference);
    const ext = `.${version.ext}` as ImageExtension; // the class of a picture's version: media/index.ts checks its bytes
    try {
      return await media.describeOriginal({ sha256: version.sha256, ext, label, read: () => originalOf(version) });
    } catch (error) {
      if (!(error instanceof OriginalUnavailable)) throw error;
      throw refusal(`${label} (version ${n} of ${item}) cannot be shown: ${error.message}.`, error);
    }
  };
}

/** How the references of one preparation are bound; undefined for a publisher without a catalog. */
export function pinnedAssets(
  input: PinnedAssetsInput,
  intent: Pick<PublishIntent, 'inputs'>,
  reviewed?: ReviewedAssetUses,
): PinnedAssets | undefined {
  const { reading: site, store, cacheDir, sourceRoots = null } = input;
  if (!site) return undefined;
  const originalOf = storedOriginals(store, cacheDir);
  if (reviewed !== undefined) {
    return (media) => reviewedAssets({ ...reviewed, describe: describeWith(media, originalOf) });
  }
  const catalog = { read: () => reading(() => site.catalog.read()) };
  const names = site.names(intent.inputs ?? null, sourceRoots);
  const { maxBytes } = site;
  return (media) => boundAssets({ catalog, names, maxBytes, describe: describeWith(media, originalOf) });
}
