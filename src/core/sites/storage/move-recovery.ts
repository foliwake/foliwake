// Recovery of a `site.move-storage` whose process is gone: the switch writes the site shows done are
// recorded on the move row first (a crash may have come between a write and its checkpoint), then the row
// is marked failed with the fixed interrupted text, so the owner sees where it stopped and Resume goes on
// from there. Rows are found by their operation's state, not by the operations recovery takes now: a
// recovery that stopped after finishing an operation and before settling its row is caught up by the next.
// The publishing the move held is already open again (a hold needs a running operation).
import type { DatabaseSync } from 'node:sqlite';

import {
  type MoveRun,
  RUNNING_STATES,
  readRun,
  settleInterrupted,
} from '../../../operations/storage-move/move-runs.js';
import { withMoveStore } from '../../../operations/storage-move/move-store.js';
import { readStateBinding } from '../../../sites/binding-records.js';
import { storageError } from './errors.js';
import { factsOf, reconcileRun } from './move-reconcile.js';

interface RecoveredSite {
  id: string;
  dbPath: string;
  stateDir: string;
  storageTarget: string | null;
}

/** A test seam, never set by the engine: runs before each move row is settled (a test fails it there). */
export const moveRecoveryTestHooks: { beforeSettle?: () => void } = {};

const RUNNING = RUNNING_STATES.map((state) => `'${state}'`).join(', ');

/** Moves that say they run while their operation has ended or is gone (whatever left them so). */
const STRANDED_SQL = `SELECT m.id FROM storage_moves m LEFT JOIN core_operations o ON o.id = m.last_operation
  WHERE m.site = ? AND m.last_operation IS NOT NULL AND m.state IN (${RUNNING})
  AND (o.id IS NULL OR o.state NOT IN ('queued', 'running', 'unknown'))`;

function settleOne(db: DatabaseSync, site: RecoveredSite, run: MoveRun, bindingTarget: string | null): boolean {
  const { code, message } = storageError('STORAGE_MOVE_INTERRUPTED');
  const operation = run.lastOperation as string;
  moveRecoveryTestHooks.beforeSettle?.();
  reconcileRun(db, run, operation, factsOf(run, site.storageTarget, bindingTarget));
  const error = { step: run.step, code, message, at: new Date().toISOString(), attempts: 1 };
  return settleInterrupted(db, site.id, operation, error);
}

/**
 * Settles every move of the site whose operation has ended or is gone while the row still says it runs: the
 * operations recovery just finished, and any an earlier recovery finished without getting to its move row
 * (it stopped between the two writes). Each is recorded where the site shows its switch got, then failed.
 */
export async function settleStrandedMoves(site: RecoveredSite): Promise<number> {
  const binding = await readStateBinding(site.stateDir).catch(() => null);
  return withMoveStore(site.dbPath, ({ db }) => {
    const rows = db.prepare(STRANDED_SQL).all(site.id) as { id: string }[];
    const runs = rows.map((row) => readRun(db, String(row.id)) as MoveRun);
    return runs.filter((run) => settleOne(db, site, run, binding?.storage_target ?? null)).length;
  });
}
