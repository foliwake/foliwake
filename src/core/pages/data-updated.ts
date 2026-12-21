// "Data updated" on the Pages answers (structured-content.md §6.6, §6.9): the preview's pages whose values from
// collections differ from the versions derived now, for the code the preview was compiled with, from the selected
// snapshots' tables. Marked through the preview's usage index, without reading a page body. A page whose uses
// record the store no longer has is marked too: it cannot be published as it is, a new preview binds it again.
import { channelMarks } from '../../collections/channel-marks.js';
import type { CollectionReading } from '../../collections/reading.js';
import type { PinnedSnapshots } from '../../collections/table-source.js';
import type { Store } from '../../store/types.js';
import type { Side } from './release-sides.js';

export interface DataUpdates {
  /** False when it cannot be told: the code, a table or a record could not be read. */
  known: boolean;
  pages: ReadonlySet<string>;
}

const NONE: DataUpdates = { known: true, pages: new Set() };

function boundEntries(preview: Side) {
  const entries = [];
  for (const [id, entry] of preview.entries) {
    if (entry.bound !== null) entries.push({ page_id: id, path: entry.path, metadata: entry.bound });
  }
  return entries;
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
    const { marking } = await channelMarks(reading, store, channel, pinned);
    if (marking === null) return NONE;
    return { known: true, pages: new Set([...marking.marked.keys(), ...marking.unknown]) };
  } catch {
    return { known: false, pages: new Set() };
  }
}
