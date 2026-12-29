// What a recorded refresh covered, and whether it was done. Pages alone are not the whole site: indexes, sitemaps and
// cached 404s are refreshed only by a purge that says so (`all_mutable`), which purges recorded by older versions do
// not.
import type { IntentInvalidation, InvalidationRow } from './db.js';

const purgedWholeSite = (invalidation: IntentInvalidation | null): boolean =>
  invalidation?.all_html === true && invalidation.all_mutable === true;

/**
 * Whether the refresh a recovery queued stands for the whole site: it still waits, or every cache acknowledged its
 * last phase. One that ended without that (a final row skipped) proves nothing.
 */
export function refreshStands(
  { state, invalidation }: { state: string; invalidation: IntentInvalidation | null },
  rows: ReadonlyArray<Pick<InvalidationRow, 'phase' | 'state' | 'all_mutable'>>,
): boolean {
  if (!purgedWholeSite(invalidation)) return false;
  if (state !== 'done') return true;
  const last = rows.filter((row) => row.phase === 'final');
  const wasPurged = last.length > 0 && last.every((row) => row.state === 'acked' && row.all_mutable === 1);
  return invalidation?.state === 'acknowledged' && wasPurged;
}
