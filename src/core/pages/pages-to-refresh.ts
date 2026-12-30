// Which "data updated" pages a new preview of every page would bring up to date. The mark on a page compares it with
// the data there is now; this decides what «Update preview» offers, so it leaves out the pages that such a preview
// shows as they are: it would only be offered again.
import type { RecordedPreview } from '../../operations/recorded-preview.js';
import type { CollectionUpdates } from './data-updated.js';
import type { Side, SideEntry } from './release-sides.js';

export interface MarkedPages {
  preview: Side;
  live: Side | null;
  /** What the state database recorded of the preview. */
  recorded: Pick<RecordedPreview, 'fromSources'>;
  /** The pages that wait for an edit of their source: they are counted there. */
  edited: ReadonlySet<string>;
  /** Marked by the collections they show. */
  collections: Pick<CollectionUpdates, 'pages' | 'now' | 'unread'>;
  /** Marked by the files of the media catalog they show. */
  media: ReadonlySet<string>;
}

const versionsOf = (entry: SideEntry | undefined) => entry?.bound?.entities?.versions ?? {};

/** New code waits in the preview: its pages are built again on that code, not on the live one. */
function isOnWaitingCode({ preview, live }: MarkedPages): boolean {
  return preview.update === 'migration' && live !== null && preview.code !== live.code;
}

/**
 * A page on waiting code whose older data is that of live: such a preview is built from the versions live has
 * (src/publish/migration-data.ts), so another one shows the same.
 */
function keepsLiveData(marked: MarkedPages, id: string): boolean {
  const { collections, preview, live } = marked;
  if (!isOnWaitingCode(marked) || collections.unread.has(id)) return false;
  const onLive = versionsOf(live?.entries.get(id));
  const older = Object.entries(versionsOf(preview.entries.get(id))).filter(
    ([name, version]) => collections.now.get(name) !== version,
  );
  return older.length > 0 && older.every(([name, version]) => onLive[name] === version);
}

/** The IDs of the marked pages that a new preview would refresh, sorted. */
export function pagesToRefresh(marked: MarkedPages): string[] {
  const { recorded, edited, collections, media } = marked;
  // A page of no source, or one left out with errors, is shown as live has it.
  const built = recorded.fromSources === null ? null : new Set(recorded.fromSources);
  const isRefreshed = (id: string): boolean => {
    if (edited.has(id) || built?.has(id) === false) return false;
    return media.has(id) || !keepsLiveData(marked, id);
  };
  return [...new Set([...collections.pages, ...media])].filter(isRefreshed).sort();
}
