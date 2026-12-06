// What recovery finds for a cancel of a storage move, or the removal of an old copy, whose process is gone.
// When the move row says that very operation ended the work (`cancelled`, `removed`, with what was done),
// the process died after the end was recorded and before its operation was: the operation succeeded, with
// that result. Otherwise it was interrupted, and asked for again it goes on where it was; its process may
// still have deletes in flight, so the storage it was emptying drains first (drain.ts).
import type { DatabaseSync } from 'node:sqlite';

import type { OperationRow, Outcome } from '../../operations/table.js';
import { sideInterrupted } from '../../operations/verdict.js';
import { recordDrain } from '../../../operations/storage-move/drain.js';

const ENDED = {
  'site.cancel-storage-move': {
    sql: "SELECT cancel_result AS result FROM storage_moves WHERE id = ? AND cancel_op = ? AND state = 'cancelled'",
    code: 'STORAGE_CANCEL_INTERRUPTED',
  },
  'site.remove-old-storage': {
    sql: `SELECT remove_result AS result FROM storage_moves WHERE id = ? AND remove_op = ?
      AND previous_state = 'removed'`,
    code: 'STORAGE_REMOVE_INTERRUPTED',
  },
} as const;

/** Records the drain of the storage the operation was emptying (a cancel: the move's new one; else the old). */
function drainEnd(db: DatabaseSync, row: OperationRow, kind: keyof typeof ENDED): void {
  const move = (row.input as { move?: unknown } | null)?.move;
  if (typeof move === 'string') recordDrain(db, move, kind === 'site.cancel-storage-move' ? 'to' : 'from');
}

/** The result the move row recorded for this operation's end, or null. */
function recordedEnd(db: DatabaseSync, row: OperationRow, sql: string): unknown {
  const move = (row.input as { move?: unknown } | null)?.move;
  if (typeof move !== 'string') return null;
  try {
    const found = db.prepare(sql).get(move, row.operation.id) as { result?: unknown } | undefined;
    return typeof found?.result === 'string' ? JSON.parse(found.result) : null;
  } catch {
    return null; // no move tables: nothing was recorded
  }
}

/** The outcome of a dead cancel or removal (`kind` one of the two), read from the move row. */
export function sideOutcome(db: DatabaseSync, row: OperationRow, kind: keyof typeof ENDED): Outcome {
  const { sql, code } = ENDED[kind];
  const result = recordedEnd(db, row, sql);
  if (result === null) {
    drainEnd(db, row, kind);
    return sideInterrupted(row.operation.steps, code);
  }
  const steps = (row.operation.steps ?? []).map((step) => ({ ...step, state: 'succeeded' as const }));
  return { state: 'succeeded', result, steps, delivery: { state: 'not_required' } };
}
