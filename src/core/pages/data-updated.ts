// "Data updated" on the Pages answers (structured-content.md §6.6, §6.9): the preview's pages whose values from
// collections differ from the versions derived now, for the code the preview was compiled with, from the selected
// snapshots' tables. Marked through the preview's usage index, without reading a page body. A page whose uses
// record the store no longer has is marked too: it cannot be published as it is, a new preview binds it again.
import { missingPages } from '../../bindings/usage-cache.js';
import { type AssetCatalog, EPOCH_KEY, mediaUpdatedPages } from '../../catalog/index.js';
import { channelMarks } from '../../collections/channel-marks.js';
import type { CollectionReading } from '../../collections/reading.js';
import type { PageEntities } from '../../collections/page-entities.js';
import type { PinnedSnapshots } from '../../collections/table-source.js';
import { type Digest, digestBytes } from '../../shared/canonical.js';
import type { Store } from '../../store/types.js';
import type { Side } from './release-sides.js';

export interface DataUpdates {
  /** False when it cannot be told: the code, a table or a record could not be read. */
  known: boolean;
  /**
   * False when a collection could not be derived (a table that cannot be read or is refused now): its pages are
   * marked, but the answer may change with no new release or selection (a table restored in place), so it is not kept.
   */
  keep: boolean;
  pages: ReadonlySet<string>;
}

/** The marks of the pages that show data of collections, and what they were told from. */
export interface CollectionUpdates extends DataUpdates {
  /** The version of each collection that could be derived now. */
  now: ReadonlyMap<string, string>;
  /** The marked pages whose uses record could not be read: whether their data changed is not known. */
  unread: ReadonlySet<string>;
}

const NONE: DataUpdates = { known: true, keep: true, pages: new Set() };

/** The marks when they cannot be told now. */
export const UNTOLD: DataUpdates = { known: false, keep: false, pages: new Set() };

const NO_VERSIONS = { now: new Map<string, string>(), unread: new Set<string>() };

function versionsNow(entities: PageEntities | null): Map<string, string> {
  const derived = [...(entities?.collections ?? [])].flatMap(([name, item]) =>
    item.kind === 'derived' ? [[name, item.version.id] as const] : [],
  );
  return new Map(derived);
}

/** Whether every collection was derived: only then may marks be kept with the releases and selections. */
function allDerived(entities: PageEntities | null): boolean {
  return [...(entities?.collections.values() ?? [])].every((item) => item.kind === 'derived');
}

function boundEntries(preview: Side) {
  const entries = [];
  for (const [id, entry] of preview.entries) {
    if (entry.bound?.entities !== undefined) entries.push({ page_id: id, path: entry.path, metadata: entry.bound });
  }
  return entries;
}

/** The pages of the preview that show pictures of the media catalog. */
const mediaEntries = (preview: Side | null) =>
  [...(preview?.entries ?? [])].flatMap(([id, { bound }]) =>
    bound?.assets === undefined ? [] : [{ page_id: id, lang: bound.lang, assets: bound.assets }],
  );

/** What the marks for the media catalog are told from, as it was seen once. */
export interface MediaSeen {
  /** The digest of the catalog's one mutable record, which is another after every change; null: none. */
  root: string | null;
  /** The pages whose uses record is gone, sorted. */
  missing: string[];
}

/** The digest of the media catalog's one mutable record, in one read; null: the site has no catalog. */
export async function catalogRoot(store: Pick<Store, 'get'>): Promise<string | null> {
  const root = await store.get(EPOCH_KEY);
  return root.status === 'ok' ? digestBytes(root.body) : null;
}

/** Null, and nothing read, for a preview without such pages. */
export async function seeMedia(store: Store, preview: Side | null): Promise<MediaSeen | null> {
  const bound = mediaEntries(preview);
  if (bound.length === 0) return null;
  const records = new Map(bound.map(({ page_id, assets }) => [page_id, assets.uses as Digest]));
  const [root, missing] = await Promise.all([catalogRoot(store), missingPages(store, 'assets', records)]);
  return { root, missing };
}

/** Two answers as one: known and kept only when both are, and nothing is marked while one is not known. */
export function bothUpdates(a: DataUpdates, b: DataUpdates): DataUpdates {
  if (!a.known || !b.known) return UNTOLD;
  return { known: true, keep: a.keep && b.keep, pages: new Set([...a.pages, ...b.pages]) };
}

/**
 * The preview's pages whose pictures of the media catalog, or the alt texts they took, changed since (media-catalog.md
 * §7.5), and those whose uses record is gone. Told for `seen`, and not kept when the store reads differently by now.
 */
export async function mediaUpdates(
  { catalog, store }: { catalog: AssetCatalog; store: Pick<Store, 'get'> },
  preview: Side | null,
  seen: MediaSeen | null,
): Promise<DataUpdates> {
  if (seen === null) return NONE;
  const gone = new Set(seen.missing);
  const there = mediaEntries(preview).filter(({ page_id }) => !gone.has(page_id));
  try {
    const { state } = await catalog.read();
    const { pages, whole } = await mediaUpdatedPages(store, state, there);
    const keep = whole && (await catalogRoot(store)) === seen.root;
    return { known: true, keep, pages: new Set([...gone, ...pages]) };
  } catch {
    return UNTOLD;
  }
}

/**
 * The preview's "data updated" pages; none without bound pages. `reading`: how the site reads its collections now,
 * null on a site without the setting `collections`; `pinned`: the snapshots the answer is kept for, so the tables
 * are read from exactly those (null: the selections when first read).
 */
export async function dataUpdatedPages(
  reading: CollectionReading | null,
  store: Pick<Store, 'get'> & Partial<Pick<Store, 'head' | 'putCreateOnly'>>,
  preview: Side | null,
  pinned: PinnedSnapshots | null = null,
): Promise<CollectionUpdates> {
  const none = { ...NONE, ...NO_VERSIONS };
  if (preview === null || reading === null) return none;
  const entries = boundEntries(preview);
  if (entries.length === 0) return none;
  try {
    const channel = { channel: 'preview' as const, siteRelease: preview.release, code: preview.code, entries };
    const { marking, entities } = await channelMarks(reading, store, channel, pinned);
    if (marking === null) return none;
    const unread = new Set(marking.unknown);
    const pages = new Set([...marking.marked.keys(), ...unread]);
    return { known: true, keep: allDerived(entities), pages, now: versionsNow(entities), unread };
  } catch {
    return { ...UNTOLD, ...NO_VERSIONS };
  }
}
