// The items of the media catalog that one entry of a release binds, and where on its page each is used
// (docs/contracts/media-catalog.md §7.1). A binding is checked whole before anything is compared: half of one tells
// nothing, and a page with half a binding is "not known", never a page without items.
import { isOccurrence } from '../../bindings/occurrences.js';
import { usesKey } from '../../bindings/store.js';
import { ASSET_SCHEME, isAssetReference } from '../../content/page-assets.js';
import { type Reference, bindsTheSame, boundVersion, referencesIn } from '../../inspect/bound-versions.js';
import type { Channel, ContentEntry } from '../../publish/records.js';
import { mapBounded } from '../../shared/bounded.js';
import { type Digest, digestRecord } from '../../shared/canonical.js';
import type { Store } from '../../store/types.js';

/** How many uses records are read at once. */
const RECORDS_AT_ONCE = 8;

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** One item on a page. */
export interface ItemOnPage {
  kind: string;
  /** The versions of it that the page binds. */
  versions: ReadonlySet<number>;
}

export interface PageBinding {
  /** The digest of the uses record; null: the page names no item. */
  uses: string | null;
  items: ReadonlyMap<string, ItemOnPage>;
  /** Equal for two bindings with the same versions, facts included. */
  versionsDigest: string;
}

const NO_BINDING: PageBinding = { uses: null, items: new Map(), versionsDigest: digestRecord({}) };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function itemsIn(versions: Record<string, unknown>, channel: Channel): PageBinding['items'] | null {
  const items = new Map<string, { kind: string; versions: Set<number> }>();
  for (const [name, value] of Object.entries(versions)) {
    const bound = boundVersion(name, value, channel);
    if (bound === null) return null;
    const { id, kind, version } = bound.item;
    const item = items.get(id) ?? { kind, versions: new Set<number>() };
    items.set(id, { kind, versions: item.versions.add(version) });
  }
  return items;
}

/** The files of the catalog that the page links are listed among its files too: each must be a bound version. */
function filesAreBound({ metadata }: ContentEntry, versions: Record<string, unknown>): boolean {
  const names = Object.keys(isObject(metadata.files) ? metadata.files : {}).filter(isAssetReference);
  return names.every((name) => Object.keys(versions).some((bound) => name === `${ASSET_SCHEME}~${bound}`));
}

/** What an entry binds; null when its binding is not whole: no list of versions, no digest, or one that is no such. */
export function bindingOf(entry: ContentEntry, channel: Channel): PageBinding | null {
  const assets: unknown = entry.metadata.assets;
  if (assets === undefined) return filesAreBound(entry, {}) ? NO_BINDING : null;
  if (!isObject(assets) || !isObject(assets.versions)) return null;
  const { versions, uses } = assets;
  if (typeof uses !== 'string' || !DIGEST.test(uses) || !filesAreBound(entry, versions)) return null;
  const items = itemsIn(versions, channel);
  return items && { uses, items, versionsDigest: digestRecord(versions) };
}

/** One place of a page that uses an item: `body:image:2`, `front:image`. */
export interface PlacedReference extends Reference {
  occ: string;
}

export type UsesRead =
  { state: 'read'; references: PlacedReference[] } | { state: 'missing' } | { state: 'unreadable' };

/** The uses records of one answer, by digest. */
export type UsesRecords = ReadonlyMap<string, UsesRead>;

function parsed(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
}

/** The rows with their places; null when a place is no such, or named twice. */
function placed(references: readonly Reference[]): PlacedReference[] | null {
  const rows = references as readonly Partial<PlacedReference>[];
  const places = new Set(rows.map(({ occ }) => occ));
  const isPlaced = rows.every(({ occ }) => typeof occ === 'string' && isOccurrence(occ));
  return isPlaced && places.size === rows.length ? (rows as PlacedReference[]) : null;
}

async function readRecord(store: Pick<Store, 'get'>, digest: string): Promise<UsesRead> {
  const object = await store.get(usesKey('assets', digest as Digest));
  if (object.status !== 'ok') return { state: 'missing' };
  const found = referencesIn({ body: object.body, value: parsed(object.body) }, digest as Digest);
  const references = found && placed(found);
  return references === null ? { state: 'unreadable' } : { state: 'read', references };
}

/** Reads each record once, a few at a time. A store that does not answer fails the whole: that is no missing record. */
export async function readUsesRecords(store: Pick<Store, 'get'>, digests: Iterable<string>): Promise<UsesRecords> {
  const wanted = [...new Set(digests)];
  const read = await mapBounded(wanted, RECORDS_AT_ONCE, (digest) => readRecord(store, digest));
  return new Map(wanted.map((digest, at) => [digest, read[at]!]));
}

/** Item → occurrence → the version used there. */
export type PlacesOfItems = ReadonlyMap<string, ReadonlyMap<string, number>>;

export type PlacesRead =
  { state: 'compared'; places: PlacesOfItems } | { state: 'record-missing' | 'record-unreadable' };

/** Where a page uses each item it binds, by its uses record. */
export function placesOf(entry: ContentEntry, { uses }: PageBinding, records: UsesRecords): PlacesRead {
  if (uses === null) return { state: 'compared', places: new Map() };
  const record = records.get(uses);
  if (record === undefined || record.state === 'missing') return { state: 'record-missing' };
  if (record.state === 'unreadable' || !bindsTheSame(entry, record.references)) return { state: 'record-unreadable' };
  const places = new Map<string, Map<string, number>>();
  for (const { occ, to } of record.references) {
    const [item, version] = to.split('@') as [string, string];
    const ofItem = places.get(item) ?? new Map<string, number>();
    places.set(item, ofItem.set(occ, Number(version)));
  }
  return { state: 'compared', places };
}
