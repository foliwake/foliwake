// The media catalog items of a preparation's pages (docs/contracts/media-catalog.md §7.4): each reference's item is
// bound to its current version once per operation, or in a reviewed publication to what the review showed. The image
// pipeline makes the variants from the private original of exactly that version, and an operation that cannot read the
// catalog or an original is refused with nothing changed. A linked file is not read: the store is asked whether it has
// it, at its size, and it must be one that can be delivered.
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
import type { DeliveryCeiling } from '../sites/delivery-ceiling.js';
import type { PublishIntent } from './db.js';
import { undeliverable } from './delivery-ceiling.js';
import { PublishError } from './errors.js';
import type { PublisherSteps } from './step-types.js';

/** The assets of a pin, once its media provider exists (snapshot.ts). */
export type PinnedAssets = (media: PublishMediaProvider) => PageAssets;

/** What the pages of a reviewed publication showed when they were reviewed (reviewed-bindings.ts). */
export interface ReviewedAssetUses extends Omit<ReviewedAssetsOptions, 'describe' | 'requireFile'> {
  /** The digests of the uses records that were read, each checked: they are not sent again. */
  verified: readonly string[];
}

export interface PinnedAssetsInput {
  reading: AssetReading | null | undefined;
  store: Pick<Store, 'get'> & Partial<Pick<Store, 'head'>>;
  /** Where originals are kept between operations; absent: read from the store every time. */
  cacheDir: string | undefined;
  sourceRoots: readonly string[] | null | undefined;
  /** The largest file that can be delivered; null: any. */
  deliveryCeiling: DeliveryCeiling | null;
  /** Asks the store for a linked file, once an operation (catalog-file-checks.ts). */
  askForFile: PublisherSteps['askForFile'];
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

/** A bound file cannot be had: `verb` says what the page does with it. */
function unavailable(place: AssetPlace, { item, n }: BoundAsset, verb: string, error: OriginalUnavailable) {
  const which = `${JSON.stringify(place.reference)} (version ${n} of ${item})`;
  return refusal(`${which} cannot be ${verb}: ${error.message}.`, error);
}

/** The check of a linked file, which names it as its author did. */
function fileCheck({ askForFile, deliveryCeiling }: PinnedAssetsInput, intent: PublishIntent) {
  return async (asset: BoundAsset, place: AssetPlace): Promise<void> => {
    const { version } = asset;
    const refused = undeliverable(`The file ${JSON.stringify(place.reference)}`, version.bytes, deliveryCeiling);
    if (refused) throw refused;
    try {
      await askForFile(intent, version);
    } catch (error) {
      throw error instanceof OriginalUnavailable ? unavailable(place, asset, 'linked', error) : error;
    }
  };
}

function describeWith(media: PublishMediaProvider, originalOf: ReturnType<typeof storedOriginals>) {
  return async (asset: BoundAsset, place: AssetPlace): Promise<MediaDescription> => {
    const { version } = asset;
    const label = JSON.stringify(place.reference);
    const ext = `.${version.ext}` as ImageExtension; // the class of a picture's version: media/index.ts checks its bytes
    try {
      return await media.describeOriginal({ sha256: version.sha256, ext, label, read: () => originalOf(version) });
    } catch (error) {
      if (!(error instanceof OriginalUnavailable)) throw error;
      throw unavailable(place, asset, 'shown', error);
    }
  };
}

/** How the references of one preparation are bound; undefined for a publisher without a catalog. */
export function pinnedAssets(
  input: PinnedAssetsInput,
  intent: PublishIntent,
  reviewed?: ReviewedAssetUses,
): PinnedAssets | undefined {
  const { reading: site, store, cacheDir, sourceRoots = null } = input;
  if (!site) return undefined;
  const originalOf = storedOriginals(store, cacheDir);
  const requireFile = fileCheck(input, intent);
  if (reviewed !== undefined) {
    return (media) => reviewedAssets({ ...reviewed, requireFile, describe: describeWith(media, originalOf) });
  }
  const catalog = { read: () => reading(() => site.catalog.read()) };
  const names = site.names(intent.inputs ?? null, sourceRoots);
  const { maxBytes } = site;
  return (media) => boundAssets({ catalog, names, maxBytes, requireFile, describe: describeWith(media, originalOf) });
}
