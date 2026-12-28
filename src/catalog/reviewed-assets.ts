// The items of a page as its reviewed preview showed them (docs/contracts/media-catalog.md §7.4): the version and the
// values of each occurrence come from the reviewed entry and its uses record, never from the catalog of now. So a
// change of an item after the review changes nothing of what goes live.
import { readUses } from '../bindings/store.js';
import type { AssetPlace, AssetUse, AssetVersion, BoundAsset, PageAssets } from '../content/page-assets.js';
import type { MediaDescription } from '../media/index.js';
import type { Digest } from '../shared/canonical.js';
import type { Store } from '../store/types.js';

/** `metadata.assets` as an entry that was read has it. */
export interface StoredAssetBinding {
  versions: Readonly<Record<string, AssetVersion>>;
  uses: string;
}

/** Occurrence → what the reviewed page showed there. */
export type ReviewedUses = ReadonlyMap<string, BoundAsset>;

/** The rows of the uses record a binding names, or null when the store no longer has it. */
export async function readAssetUses(
  store: Pick<Store, 'get'>,
  { uses }: Pick<StoredAssetBinding, 'uses'>,
): Promise<AssetUse[] | null> {
  const record = await readUses(store, 'assets', uses as Digest);
  if (record === null) return null;
  return (JSON.parse(Buffer.from(record).toString('utf8')) as { uses: AssetUse[] }).uses;
}

/** A use as it was: `took` holds the alt text and the file name the page took; what is not there it did not take. */
function boundAsReviewed({ to, took }: AssetUse, { versions }: StoredAssetBinding): BoundAsset {
  const version = versions[to];
  if (version === undefined) throw new Error(`asset uses: ${to} is used and not bound`);
  const at = to.lastIndexOf('@');
  const bound = { item: to.slice(0, at), n: Number(to.slice(at + 1)), version, alt: () => took.alt ?? null };
  return { kind: 'bound', ...bound, ...(took.name === undefined ? {} : { name: took.name }) };
}

/** What a reviewed entry showed, by occurrence; null when its uses record is gone. */
export async function readReviewedUses(
  store: Pick<Store, 'get'>,
  binding: StoredAssetBinding,
): Promise<ReviewedUses | null> {
  const uses = await readAssetUses(store, binding);
  return uses && new Map(uses.map((use) => [use.occ, boundAsReviewed(use, binding)]));
}

export interface ReviewedAssetsOptions {
  /** Page ID → what its reviewed entry showed; an empty map for a page that showed no item. */
  pages: ReadonlyMap<string, ReviewedUses>;
  /** The refusal of an occurrence no reviewed entry has. */
  missing(place: AssetPlace): Error;
  describe(asset: BoundAsset, place: AssetPlace): Promise<MediaDescription>;
  requireFile?: PageAssets['requireFile'];
}

/** The items of a reviewed publication. No catalog is read. */
export function reviewedAssets({ pages, missing, describe, requireFile }: ReviewedAssetsOptions): PageAssets {
  return {
    ...(requireFile === undefined ? {} : { requireFile }),
    async resolve(place) {
      const bound = place.pageId === null ? undefined : pages.get(place.pageId)?.get(place.occ);
      if (bound === undefined) throw missing(place);
      return bound;
    },
    describe(asset, place) {
      if (asset.kind !== 'bound') throw new Error('page assets: a reviewed publication shows bound versions only');
      return describe(asset, place);
    },
  };
}
