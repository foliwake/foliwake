// How `asset:` references of pages are resolved on a site with its catalog at hand (docs/contracts/media-catalog.md
// §6.1, §7.4). The catalog is read once per build, at the first reference, so a site whose pages name no item reads
// nothing more, and every page of a build sees one state. A sync turns names into items and keeps them in the source
// snapshot; a preview binds the current version of exactly those items.
import type {
  AssetAnswer,
  AssetPlace,
  AssetProblem,
  AssetUseKind,
  BoundAsset,
  PageAssets,
  ShownAsset,
} from '../content/page-assets.js';
import type { MediaDescription } from '../media/index.js';
import { factsOf } from './asset-facts.js';
import { badReference, missingItem, reboundAsset, unknownAsset, unresolvedAsset } from './asset-problems.js';
import type { CatalogRead } from './journal/catalog.js';
import type { CatalogItem } from './journal/types.js';
import { AssetIndex, nameOf } from './references.js';
import { usableAsset } from './usable.js';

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

/** The item a reference names now; `suggest`: whether the names of other items may be told. */
function itemNow(index: AssetIndex, { reference, use }: AssetPlace, suggest: boolean): CatalogItem | AssetProblem {
  const name = nameOf(reference);
  if (typeof name === 'string') return badReference(reference, name);
  const near = () => (suggest && name.by === 'path' ? index.near(name.path, use) : []);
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

export type NameMeaning = { kind: 'item'; item: string } | AssetProblem;

export interface CheckedAssets extends PageAssets {
  /** What a name that no page shows is kept as (keptName). */
  meaning(reference: string): Promise<NameMeaning | null>;
}

/**
 * Names resolved now and checked, for a sync and for `page check`: the item exists, can be used where it is named
 * (usable.ts), and is the one the reference meant before. No bytes are read: they passed their check when they were
 * stored.
 */
export function checkedAssets(options: CheckedAssetsOptions): CheckedAssets {
  const { catalog, maxBytes, suggest } = options;
  const items = onceRead(catalog);
  const earlier = once(options.before ?? (async (): Promise<NameMap> => ({})));
  const resolve = async (place: AssetPlace): Promise<AssetAnswer> => {
    const { reference, use } = place;
    const item = itemNow(await items(), place, suggest);
    if (isProblem(item)) return item;
    const names = await earlier();
    const known = Object.hasOwn(names, reference) ? names[reference]!.item : item.id;
    if (known !== item.id) return reboundAsset(reference, known, item.id);
    return usableAsset(factsOf(item), { reference, use, maxBytes });
  };
  const meaning = async (reference: string) => keptName(reference, await earlier(), await items());
  return { resolve, describe: async () => UNSEEN, meaning };
}

/** Why the item with this id may not be used where `reference` stands; null: it may. */
export type ItemCheck = (named: { reference: string; use: AssetUseKind }, id: string) => AssetProblem | null;

/**
 * Judges items that pages were made with once more, by one new read of the catalog: one may have been put in the trash
 * since. The same check as when they were resolved.
 */
export async function checkAgain({ catalog, maxBytes }: Pick<CheckedAssetsOptions, 'catalog' | 'maxBytes'>) {
  const index = new AssetIndex((await catalog.read()).state);
  const check: ItemCheck = ({ reference, use }, id) => {
    const item = index.find({ by: 'id', id });
    if (item === null) return missingItem(reference, id);
    const found = usableAsset(factsOf(item), { reference, use, maxBytes });
    return found.kind === 'problem' ? found : null;
  };
  return check;
}

/**
 * What a name is kept as that no page shows (a block the live code does not know). It means what it meant before, or
 * the item it names now, whatever else is wrong with that item: who shows it later checks it. Null: nothing yet.
 * `items` null: there is no catalog to ask.
 */
export function keptName(reference: string, before: NameMap, items: AssetIndex | null): NameMeaning | null {
  const name = nameOf(reference);
  if (typeof name === 'string') return badReference(reference, name);
  const known = Object.hasOwn(before, reference) ? before[reference]!.item : null;
  const now = items?.find(name)?.id ?? known;
  if (now === null) return null;
  return known === null || known === now ? { kind: 'item', item: now } : reboundAsset(reference, known, now);
}

/** Which items the references of a page mean: the map of its source's snapshot; null for a working folder. */
export type FrozenNames = (source: string) => Promise<NameMap | null>;

export interface BoundAssetsOptions {
  catalog: AssetCatalog;
  names: FrozenNames;
  /** The site's limit of an image, in bytes. */
  maxBytes: number;
  describe(asset: BoundAsset, place: AssetPlace): Promise<MediaDescription>;
  requireFile?: PageAssets['requireFile'];
}

/**
 * Versions bound for a preview, or a publication without one: the current version of the item each reference meant when
 * its source was synced. A page of a working folder has no snapshot: its names are resolved now.
 */
export function boundAssets(options: BoundAssetsOptions): PageAssets {
  const { catalog, names, maxBytes, describe, requireFile } = options;
  const items = onceRead(catalog);
  const itemOf = async (place: AssetPlace): Promise<CatalogItem | AssetProblem> => {
    const { reference, source } = place;
    const frozen = await names(source);
    if (frozen === null) return itemNow(await items(), place, false);
    if (!Object.hasOwn(frozen, reference)) return unresolvedAsset(reference);
    const { item: id } = frozen[reference]!;
    return (await items()).find({ by: 'id', id }) ?? missingItem(reference, id);
  };
  const resolve = async (place: AssetPlace): Promise<AssetAnswer> => {
    const item = await itemOf(place);
    return isProblem(item) ? item : usableAsset(factsOf(item), { ...place, maxBytes });
  };
  const bound: PageAssets = { resolve, describe: (asset, place) => describe(requireBound(asset), place) };
  return requireFile === undefined ? bound : { ...bound, requireFile };
}

function requireBound(asset: ShownAsset): BoundAsset {
  if (asset.kind === 'bound') return asset;
  throw new Error('page assets: a preview shows bound versions only');
}
