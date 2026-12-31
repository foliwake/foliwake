// Recovery of a `site.move-storage` whose process is gone: the switch writes the site shows done are
// recorded on the move row first (a crash may have come between a write and its checkpoint), then the row
// is marked failed with the fixed interrupted text, so the owner sees where it stopped and Resume goes on
// from there. Rows are found by their operation's state, not by the operations recovery takes now: a
// recovery that stopped after finishing an operation and before settling its row is caught up by the next.
// The publishing the move held is already open again (a hold needs a running operation).
import type { DatabaseSync } from 'node:sqlite';

import { rollBack } from '../../../shared/sqlite-transaction.js';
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

/**
 * Test seams, never set by the engine: `afterSelect` runs between finding the stranded moves and settling
 * them (a test resumes one there); `beforeSettle` before each row is settled (a test fails it there).
 */
export const moveRecoveryTestHooks: { afterSelect?: () => Promise<void>; beforeSettle?: () => void } = {};

const RUNNING = RUNNING_STATES.map((state) => `'${state}'`).join(', ');

/** Moves that say they run while their operation has ended or is gone (whatever left them so). */
const STRANDED_SQL = `SELECT m.id, m.last_operation FROM storage_moves m
  LEFT JOIN core_operations o ON o.id = m.last_operation
  WHERE m.site = ? AND m.last_operation IS NOT NULL AND m.state IN (${RUNNING})
  AND (o.id IS NULL OR o.state NOT IN ('queued', 'running', 'unknown'))`;

/** The same, for one move and the operation it was found with: still stranded by that very operation. */
const STILL_STRANDED_SQL = `SELECT 1 FROM storage_moves m LEFT JOIN core_operations o ON o.id = m.last_operation
  WHERE m.id = ? AND m.last_operation = ? AND m.state IN (${RUNNING})
  AND (o.id IS NULL OR o.state NOT IN ('queued', 'running', 'unknown'))`;

interface Stranded {
  id: string;
  operation: string;
}

function strandedIn(db: DatabaseSync, siteId: string): Stranded[] {
  const rows = db.prepare(STRANDED_SQL).all(siteId) as Record<string, unknown>[];
  return rows.map((row) => ({ id: String(row.id), operation: String(row.last_operation) }));
}

/** Settles one move if its operation is still the ended one it was found with (else a resume took it). */
function settleIfStill(db: DatabaseSync, site: RecoveredSite, found: Stranded, bindingTarget: string | null) {
  if (!db.prepare(STILL_STRANDED_SQL).get(found.id, found.operation)) return false;
  moveRecoveryTestHooks.beforeSettle?.();
  const run = readRun(db, found.id) as MoveRun;
  reconcileRun(db, run, found.operation, factsOf(run, site.storageTarget, bindingTarget));
  const { code, message } = storageError('STORAGE_MOVE_INTERRUPTED');
  const error = { step: run.step, code, message, at: new Date().toISOString(), attempts: 1 };
  return settleInterrupted(db, site.id, found.operation, error);
}

/** The recheck and the writes of every found move in one synchronous write transaction. */
function settleFound(db: DatabaseSync, site: RecoveredSite, found: Stranded[], bindingTarget: string | null) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const settled = found.filter((one) => settleIfStill(db, site, one, bindingTarget)).length;
    db.exec('COMMIT');
    return settled;
  } catch (error) {
    rollBack(db);
    throw error;
  }
}

/**
 * Settles every move of the site whose operation has ended or is gone while the row still says it runs: the
 * operations recovery just finished, and any an earlier recovery finished without getting to its move row
 * (it stopped between the two writes). Each is recorded where the site shows its switch got, then failed.
 * A move a resume took meanwhile (another operation, running) is left alone.
 */
export async function settleStrandedMoves(site: RecoveredSite): Promise<number> {
  const binding = await readStateBinding(site.stateDir).catch(() => null);
  const found = await withMoveStore(site.dbPath, ({ db }) => strandedIn(db, site.id));
  if (found.length === 0) return 0;
  await moveRecoveryTestHooks.afterSelect?.();
  return withMoveStore(site.dbPath, ({ db }) => settleFound(db, site, found, binding?.storage_target ?? null));
}
