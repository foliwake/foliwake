// When the files of a source taken out of the site for good may go (snapshot-gc.ts removes them). Its selected
// snapshot, its last used ones and the site setting `snapshots` hold nothing any more. What holds them:
//
//   - an operation that has not finished, and the newest preview, as for any source;
//   - until a preview was made without the source and compared (exactly the pages of the other sources), all of them;
//   - for a week after the retirement, the readers that opened them before it: they register nothing, so the floor
//     is the one of the setting `keepDays` (snapshot-retention.ts).
//
// Then the source's whole folder goes, with its caches and its selection.
import type { RetiredSource } from './identity-schema.js';
import { MIN_KEEP_DAYS } from './snapshot-retention.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The first moment the files may go, whatever else holds them; a time that cannot be read is never over. */
export function readersGoneAt({ retired_at }: RetiredSource): number {
  const retired = Date.parse(retired_at);
  return Number.isNaN(retired) ? Number.POSITIVE_INFINITY : retired + MIN_KEEP_DAYS * DAY_MS;
}

/** Whether nothing but an unfinished operation or the newest preview may still hold files of the source. */
export function mayBeCleaned(retired: RetiredSource, now: number): boolean {
  return retired.checked_preview !== null && now >= readersGoneAt(retired);
}
