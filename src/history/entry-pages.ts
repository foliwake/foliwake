// How many pages of their own the listed versions have (src/operations/live-pages.ts), for the words of History: a
// version without any is never «live», and a return to one took the site offline.
//
// Counting reads the whole page list of a version, so only those are counted whose words depend on it: the live one and
// the one before (to which an Undo goes), the one the site was made with, and the returns to an earlier version.
import { livePagesOf } from '../operations/live-pages.js';
import type { Site } from '../sites/config.js';
import { openStore } from '../store/index.js';
import type { HistoryEntry } from './chain.js';

/** `livePages`: absent when it was not counted, null when it cannot be told. */
export type CountedEntry = HistoryEntry & { livePages?: number | null };

const isCounted = ({ event }: HistoryEntry, index: number): boolean =>
  index < 2 || event === 'init' || event === 'rollback_full';

export async function withLivePages(site: Site, entries: readonly HistoryEntry[]): Promise<CountedEntry[]> {
  const store = openStore(site.store as Parameters<typeof openStore>[0]);
  const counted: CountedEntry[] = [];
  for (const [index, entry] of entries.entries()) {
    const pages = isCounted(entry, index) ? await livePagesOf(site.storageTarget, store, entry.release) : undefined;
    counted.push(pages === undefined ? entry : { ...entry, livePages: pages?.count ?? null });
  }
  return counted;
}
