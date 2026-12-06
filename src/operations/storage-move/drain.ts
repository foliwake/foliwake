// The drain of a cancel or a removal of an old copy that recovery took from its operation: that operation's
// process may still have deletes in flight to the storage it was emptying (a request that passed its claim
// check and was sent, then stalled). Recovery records on the move row until when they may still land: the
// bucket admin's delete deadline plus a margin. Until then no move goes onto that storage, and the operation
// that takes the work over deletes nothing there; after it, no delete of the old process lands any more.
import type { DatabaseSync } from 'node:sqlite';

import { deleteBounds } from '../../store/bucket-admin.js';
import type { Row } from './move-ledger-rows.js';

/** The margin after the delete deadline, for a request the service took and acts on late. Tests set it lower. */
export const drainBounds = { marginMs: 30_000 };

/** How long deletes of a process that lost its work may still land. */
export const drainMs = (): number => deleteBounds.timeoutMs + drainBounds.marginMs;

const RECORD_SQL = `UPDATE storage_moves SET drain_until = MAX(COALESCE(drain_until, 0), ?),
  drain_target = CASE ? WHEN 'to' THEN to_target ELSE from_target END WHERE id = ?`;

/**
 * Records that deletes to one end of the move (`to`: the storage a cancel empties; `from`: the old copy a
 * removal empties) may land until `drainMs` from now.
 */
export function recordDrain(db: DatabaseSync, moveId: string, end: 'to' | 'from', nowMs = Date.now()): void {
  db.prepare(RECORD_SQL).run(nowMs + drainMs(), end, moveId);
}

const ONTO_SQL = `SELECT MAX(drain_until) AS until FROM storage_moves
  WHERE site = ? AND drain_target = ? AND drain_until > ?`;

/** Whether deletes of a taken-over process may still land in this storage of the site. */
export function drainingOnto(db: DatabaseSync, site: string, target: string, nowMs = Date.now()): boolean {
  return Boolean((db.prepare(ONTO_SQL).get(site, target, nowMs) as Row | undefined)?.until);
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until deletes of an earlier, taken-over operation of this move can no longer land. */
export async function waitForDrain(db: DatabaseSync, moveId: string): Promise<void> {
  const sql = 'SELECT drain_until FROM storage_moves WHERE id = ?';
  for (;;) {
    const until = Number((db.prepare(sql).get(moveId) as Row | undefined)?.drain_until ?? 0);
    const left = until - Date.now();
    if (left <= 0) return;
    await pause(Math.min(left, 1000));
  }
}
