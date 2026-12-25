// "Data updated" on the Pages answers (structured-content.md §6.6, §6.9): the preview's pages whose values from
// collections differ from the versions derived now, for the code the preview was compiled with, from the selected
// snapshots' tables. Marked through the preview's usage index, without reading a page body. A page whose uses
// record the store no longer has is marked too: it cannot be published as it is, a new preview binds it again.
import { type AssetCatalog, mediaUpdatedPages } from '../../catalog/index.js';
import { channelMarks } from '../../collections/channel-marks.js';
import type { CollectionReading } from '../../collections/reading.js';
import type { PageEntities } from '../../collections/page-entities.js';
import type { PinnedSnapshots } from '../../collections/table-source.js';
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

const NONE: DataUpdates = { known: true, keep: true, pages: new Set() };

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

/** Whether a page of the preview shows a picture of the media catalog. */
export const bindsMedia = (preview: Side | null): boolean =>
  [...(preview?.entries.values() ?? [])].some(({ bound }) => bound?.assets !== undefined);

/** Two answers as one: known and kept only when both are. */
export function bothUpdates(a: DataUpdates, b: DataUpdates): DataUpdates {
  return { known: a.known && b.known, keep: a.keep && b.keep, pages: new Set([...a.pages, ...b.pages]) };
}

/**
 * The preview's pages whose pictures of the media catalog, or the alt texts they took, changed since (media-catalog.md
 * §7.5): marked as "data updated" too. The catalog is read only when a page of the preview is bound to it.
 */
export async function mediaUpdates(catalog: AssetCatalog, store: Store, preview: Side | null): Promise<DataUpdates> {
  const bound = [...(preview?.entries ?? [])].flatMap(([id, { bound: side }]) =>
    side?.assets === undefined ? [] : [{ page_id: id, lang: side.lang, assets: side.assets }],
  );
  if (bound.length === 0) return NONE;
  try {
    const { state } = await catalog.read();
    const { pages, whole } = await mediaUpdatedPages(store, state, bound);
    return { known: true, keep: whole, pages };
  } catch {
    return { known: false, keep: false, pages: new Set() };
  }
}

/**
 * The preview's "data updated" pages; none without bound pages. `reading`: how the site reads its collections now,
 * null on a site without the setting `collections`; `pinned`: the snapshots the answer is kept for, so the tables
 * are read from exactly those (null: the selections when first read).
 */
export async function dataUpdatedPages(
  reading: CollectionReading | null,
  store: Store,
  preview: Side | null,
  pinned: PinnedSnapshots | null = null,
): Promise<DataUpdates> {
  if (preview === null || reading === null) return NONE;
  const entries = boundEntries(preview);
  if (entries.length === 0) return NONE;
  try {
    const channel = { channel: 'preview' as const, siteRelease: preview.release, code: preview.code, entries };
    const { marking, entities } = await channelMarks(reading, store, channel, pinned);
    if (marking === null) return NONE;
    const pages = new Set([...marking.marked.keys(), ...marking.unknown]);
    return { known: true, keep: allDerived(entities), pages };
  } catch {
    return { known: false, keep: false, pages: new Set() };
  }
}
