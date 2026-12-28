// The items of the media catalog that one entry of a release binds, and where on its page each is used
// (docs/contracts/media-catalog.md §7.1). A binding is checked whole before anything is compared: half of one tells
// nothing, and a page with half a binding is "not known", never a page without items.
import { isOccurrence } from '../../bindings/occurrences.js';
import { usesKey } from '../../bindings/store.js';
import { PICTURE_KIND } from '../../catalog/index.js';
import { type AssetUseKind, type PageAssetUse, isAssetReference } from '../../content/page-assets.js';
import { type Reference, bindsTheSame, boundVersion, referencesIn } from '../../inspect/bound-versions.js';
import { catalogFilesOf } from '../../publish/catalog-files.js';
import { asLiveEntry } from '../../publish/preview-entries.js';
import type { Channel, ContentEntry, EntryDataFile } from '../../publish/records.js';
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

const isRowOf = (row: unknown, file: EntryDataFile): boolean =>
  isObject(row) && (['sha256', 'ext', 'kind', 'bytes'] as const).every((fact) => row[fact] === file[fact]);

/**
 * Whether the files of the catalog among an entry's files are those its versions give it, and no others
 * (src/publish/catalog-files.ts): each linked file has its row, with the same facts, and its stored copy is listed.
 */
function filesAreBound(entry: ContentEntry, versions: PageAssetUse['versions']): boolean {
  const files: Record<string, unknown> = isObject(entry.metadata.files) ? entry.metadata.files : {};
  const expected = catalogFilesOf({ versions });
  const media = new Set(asLiveEntry(entry).media);
  return (
    Object.keys(files).every((name) => !isAssetReference(name) || Object.hasOwn(expected.files, name)) &&
    Object.entries(expected.files).every(([name, file]) => Object.hasOwn(files, name) && isRowOf(files[name], file)) &&
    expected.keys.every((key) => media.has(key))
  );
}

/** What an entry binds; null when its binding is not whole: no list of versions, no digest, or one that is no such. */
export function bindingOf(entry: ContentEntry, channel: Channel): PageBinding | null {
  const assets: unknown = entry.metadata.assets;
  if (assets === undefined) return filesAreBound(entry, {}) ? NO_BINDING : null;
  if (!isObject(assets) || !isObject(assets.versions)) return null;
  const { versions, uses } = assets;
  if (typeof uses !== 'string' || !DIGEST.test(uses)) return null;
  const items = itemsIn(versions, channel);
  // Every version was read as one, so the facts its row must have are there.
  if (items === null || !filesAreBound(entry, versions as PageAssetUse['versions'])) return null;
  return { uses, items, versionsDigest: digestRecord(versions) };
}

/** One place of a page that uses an item: `body:image:2`, `front:image`. */
export interface PlacedReference extends Reference {
  occ: string;
  use: AssetUseKind;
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

/** A picture is shown, a file of any other kind is linked. */
const fitsKind = ({ to, use }: PlacedReference, items: PageBinding['items']): boolean =>
  use === (items.get(to.split('@')[0]!)?.kind === PICTURE_KIND ? 'image' : 'file');

/** Where a page uses each item it binds, by its uses record. */
export function placesOf(entry: ContentEntry, { uses, items }: PageBinding, records: UsesRecords): PlacesRead {
  if (uses === null) return { state: 'compared', places: new Map() };
  const record = records.get(uses);
  if (record === undefined || record.state === 'missing') return { state: 'record-missing' };
  if (record.state === 'unreadable' || !bindsTheSame(entry, record.references)) return { state: 'record-unreadable' };
  if (!record.references.every((reference) => fitsKind(reference, items))) return { state: 'record-unreadable' };
  const places = new Map<string, Map<string, number>>();
  for (const { occ, to } of record.references) {
    const [item, version] = to.split('@') as [string, string];
    const ofItem = places.get(item) ?? new Map<string, number>();
    places.set(item, ofItem.set(occ, Number(version)));
  }
  return { state: 'compared', places };
}
