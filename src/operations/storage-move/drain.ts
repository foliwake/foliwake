// The drain of a cancel or a removal of an old copy whose operation stopped after it began deleting (recovery
// took it, or it failed): its process may still have deletes in flight to the storage it was emptying (sent,
// then stalled; or taken by the service, which acts on it late). The move row records until when they may
// still land: the bucket admin's delete deadline plus a margin. Until then no move goes onto that storage,
// and the operation that takes the work over deletes nothing there.
//
// The guard is time-based. The wall-clock end is what the row keeps (it is shared by processes and survives a
// restart); a wall clock may jump, so a process never trusts it alone. The rule, safe against both jumps:
//   - a process measures every wait with its monotonic clock, from the moment it first sees a drain (the
//     process that records one sees it as it records it);
//   - it waits what the record says is left then (never more than one full drain: a clock set back cannot
//     stretch it), or, when the recorded end has already passed by less than one full drain (a clock set
//     forward, or a restart within the drain), one full drain from that moment;
//   - only a recorded end more than one full drain in the past is taken as over at once.
// A forward jump of more than one full drain between the record and a restarted process's first sight is the
// one case it cannot see.
import { performance } from 'node:perf_hooks';
import type { DatabaseSync } from 'node:sqlite';

import { deleteBounds } from '../../store/bucket-admin.js';
import type { Row } from './move-ledger-rows.js';

/** The margin after the delete deadline, for a request the service took and acts on late. Tests set it lower. */
export const drainBounds = { marginMs: 30_000 };

/** The clocks of the drain: wall time (shared, recorded) and monotonic time (this process). Tests replace it. */
export const drainClock = { wall: (): number => Date.now(), monotonic: (): number => performance.now() };

/** How long deletes of a process that lost its work may still land. */
export const drainMs = (): number => deleteBounds.timeoutMs + drainBounds.marginMs;

/** Drains this process has seen: by move and recorded end, the monotonic time it may open at. */
const sightings = new Map<string, number>();

/** Forgets what this process saw (a test of a restart). */
export function forgetDrainSightings(): void {
  sightings.clear();
}

/** How long a drain recorded to end at `until` (wall time) still runs, seen now for the first time. */
function waitAtFirstSight(until: number): number {
  const left = until - drainClock.wall();
  if (left > 0) return Math.min(left, drainMs());
  return -left > drainMs() ? 0 : drainMs();
}

/** The monotonic time this process opens the drain of `moveId` recorded to end at `until`. */
function opensAt(moveId: string, until: number): number {
  const key = `${moveId}:${until}`;
  let opens = sightings.get(key);
  if (opens === undefined) {
    opens = drainClock.monotonic() + waitAtFirstSight(until);
    sightings.set(key, opens);
  }
  return opens;
}

/** How long the drain of this row still runs, for this process (0: over). */
function leftOf(moveId: string, until: unknown): number {
  if (until === null || until === undefined) return 0;
  return Math.max(0, opensAt(moveId, Number(until)) - drainClock.monotonic());
}

const RECORD_SQL = `UPDATE storage_moves SET drain_until = ?,
  drain_target = CASE ? WHEN 'to' THEN to_target ELSE from_target END WHERE id = ?`;

/**
 * Records that deletes to one end of the move (`to`: the storage a cancel empties; `from`: the old copy a
 * removal empties) may land for one full drain from now, and sees it at once (this process opens it by its
 * monotonic clock).
 */
export function recordDrain(db: DatabaseSync, moveId: string, end: 'to' | 'from'): void {
  const until = drainClock.wall() + drainMs();
  db.prepare(RECORD_SQL).run(until, end, moveId);
  sightings.set(`${moveId}:${until}`, drainClock.monotonic() + drainMs());
}

const ONTO_SQL = 'SELECT id, drain_until FROM storage_moves WHERE site = ? AND drain_target = ?';

/** Whether deletes of a stopped cancel or removal may still land in this storage of the site. */
export function drainingOnto(db: DatabaseSync, site: string, target: string): boolean {
  const rows = db.prepare(ONTO_SQL).all(site, target) as Row[];
  return rows.some((row) => leftOf(String(row.id), row.drain_until) > 0);
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until deletes of an earlier, stopped operation of this move can no longer land. */
export async function waitForDrain(db: DatabaseSync, moveId: string): Promise<void> {
  const sql = 'SELECT drain_until FROM storage_moves WHERE id = ?';
  for (;;) {
    const left = leftOf(moveId, (db.prepare(sql).get(moveId) as Row | undefined)?.drain_until);
    if (left <= 0) return;
    await pause(Math.min(left, 1000));
  }
}

/**
 * Runs a delete step of a cancel or a removal; when it fails, deletes it sent may still land, so the storage
 * it was emptying (`end` of the move) drains before anything goes onto it or deletes there again.
 */
export async function deletingWithDrain<T>(
  db: DatabaseSync,
  moveId: string,
  end: 'to' | 'from',
  deletes: () => Promise<T>,
): Promise<T> {
  try {
    return await deletes();
  } catch (error) {
    recordDrain(db, moveId, end);
    throw error;
  }
}
