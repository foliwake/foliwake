// How `asset:` references of pages are resolved on a site with its catalog at hand (docs/contracts/media-catalog.md
// §6.1, §7.4). The catalog is read once per build, at the first reference, so a site whose pages name no item reads
// nothing more, and every page of a build sees one state. A sync turns names into items and keeps them in the source
// snapshot; a preview binds the current version of exactly those items.
import type {
  AssetAnswer,
  AssetPlace,
  AssetProblem,
  BoundAsset,
  PageAssets,
  UncheckedAsset,
} from '../content/page-assets.js';
import type { MediaDescription } from '../media/index.js';
import { boundTo, factsOf } from './asset-facts.js';
import {
  badReference,
  missingItem,
  notAPicture,
  reboundAsset,
  unknownAsset,
  unresolvedAsset,
} from './asset-problems.js';
import type { CatalogRead } from './journal/catalog.js';
import type { CatalogItem } from './journal/types.js';
import { AssetIndex, nameOf } from './references.js';

/** Where the items come from: a catalog's `read`. */
export interface AssetCatalog {
  read(): Promise<Pick<CatalogRead, 'state'>>;
}

function once<T>(read: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | null = null;
  return () => (value ??= read());
}

/** The items of one build, read at the first question. */
const onceRead = (catalog: AssetCatalog) => once(async () => new AssetIndex((await catalog.read()).state));

const KINDS_SHOWN = new Set(['image']);

/** The item's current version where an image is needed. */
function pictureOf(item: CatalogItem, { reference }: AssetPlace): BoundAsset | AssetProblem {
  return KINDS_SHOWN.has(item.kind) ? boundTo(factsOf(item)) : notAPicture(reference, item.kind);
}

/** The item a reference names now; `suggest`: whether the names of other items may be told. */
function itemNow(index: AssetIndex, reference: string, suggest: boolean): CatalogItem | AssetProblem {
  const name = nameOf(reference);
  if (typeof name === 'string') return badReference(reference, name);
  const near = () => (suggest && name.by === 'path' ? index.near(name.path) : []);
  return index.find(name) ?? unknownAsset(reference, near());
}

const isProblem = (found: CatalogItem | AssetProblem): found is AssetProblem =>
  'kind' in found && found.kind === 'problem';

/** A picture whose HTML nobody sees: a sync and `page check` need to know only that there is one. */
export const UNSEEN: MediaDescription = {
  ok: true,
  width: 1,
  height: 1,
  src: '/media/unchecked',
  srcset: [{ width: 1, url: '/media/unchecked' }],
};

/** Reference as written → the item it means: the map `assets` of a source snapshot (contract §6.1). */
export type NameMap = Readonly<Record<string, { item: string }>>;

export interface CheckedAssetsOptions {
  catalog: AssetCatalog;
  /** The site's limit of an image, in bytes. */
  maxBytes: number;
  /** Whether the names of other items may be told to who asks (contract §9). */
  suggest: boolean;
  /** Reference → item in the snapshot selected now, read at the first reference; absent: nothing is selected. */
  before?: () => Promise<NameMap>;
}

const megabytes = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

const overLimit = (reference: string, bytes: number, maxBytes: number): AssetProblem => ({
  kind: 'problem',
  code: 'CONTENT_ASSET_TOO_LARGE',
  message: `Image ${JSON.stringify(reference)} is ${megabytes(bytes)}; the limit is ${megabytes(maxBytes)}.`,
  fix: 'Add a smaller version of the item, or raise the image limit of the site.',
});

/**
 * Names resolved now and checked, for a sync and for `page check`: the item exists, is a picture and within the site's
 * limit, and is the one the reference meant before. No bytes are read: they passed their check when they were stored.
 */
export function checkedAssets(options: CheckedAssetsOptions): PageAssets {
  const { catalog, maxBytes, suggest } = options;
  const items = onceRead(catalog);
  const earlier = once(options.before ?? (async (): Promise<NameMap> => ({})));
  const resolve = async (place: AssetPlace): Promise<AssetAnswer> => {
    const { reference } = place;
    const item = itemNow(await items(), reference, suggest);
    if (isProblem(item)) return item;
    const names = await earlier();
    const known = Object.hasOwn(names, reference) ? names[reference]!.item : item.id;
    if (known !== item.id) return reboundAsset(reference, known, item.id);
    const { bytes } = factsOf(item).version;
    return bytes > maxBytes ? overLimit(reference, bytes, maxBytes) : pictureOf(item, place);
  };
  return { resolve, describe: async () => UNSEEN };
}

/** Which items the references of a page mean: the map of its source's snapshot; null for a working folder. */
export type FrozenNames = (source: string) => Promise<NameMap | null>;

export interface BoundAssetsOptions {
  catalog: AssetCatalog;
  names: FrozenNames;
  describe(asset: BoundAsset, place: AssetPlace): Promise<MediaDescription>;
}

/**
 * Versions bound for a preview, or a publication without one: the current version of the item each reference meant when
 * its source was synced. A page of a working folder has no snapshot: its names are resolved now.
 */
export function boundAssets({ catalog, names, describe }: BoundAssetsOptions): PageAssets {
  const items = onceRead(catalog);
  const itemOf = async ({ reference, source }: AssetPlace): Promise<CatalogItem | AssetProblem> => {
    const frozen = await names(source);
    if (frozen === null) return itemNow(await items(), reference, true);
    if (!Object.hasOwn(frozen, reference)) return unresolvedAsset(reference);
    const { item: id } = frozen[reference]!;
    return (await items()).find({ by: 'id', id }) ?? missingItem(reference, id);
  };
  const resolve = async (place: AssetPlace): Promise<AssetAnswer> => {
    const item = await itemOf(place);
    return isProblem(item) ? item : pictureOf(item, place);
  };
  return { resolve, describe: (asset, place) => describe(requireBound(asset), place) };
}

function requireBound(asset: BoundAsset | UncheckedAsset): BoundAsset {
  if (asset.kind === 'bound') return asset;
  throw new Error('page assets: a preview shows bound versions only');
}
