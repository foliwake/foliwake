// The run side of a move row (`storage_moves`): who works on it (`last_operation`), whether publishing
// pauses for the whole move, where the switch got (fence, commit, sweep), how it ended, and the error and
// warnings the owner sees. The copy and the check keep their own columns (./move-ledger.ts).
//
// Every write that moves the state of a run names the operation that works on it: a run that lost its
// operation (recovery took it, a resume started another one) changes nothing any more.
import type { DatabaseSync } from 'node:sqlite';

import { moveOf } from './move-ledger.js';
import { type Row, now, run, textOrNull } from './move-ledger-rows.js';
import type { MoveRecord, MoveState, MoveStep } from './records.js';

/** The columns this module adds to `storage_moves` (also to a table an earlier engine made). */
const RUN_COLUMNS: readonly (readonly [string, string])[] = [
  ['pause_publishing', 'INTEGER NOT NULL DEFAULT 0'],
  ['created_target', 'INTEGER NOT NULL DEFAULT 0'],
  ['fenced_at', 'TEXT'],
  ['committed_at', 'TEXT'],
  ['swept_at', 'TEXT'],
  ['finished_at', 'TEXT'],
  ['previous_state', 'TEXT'],
  ['error', 'TEXT'],
  ['warnings', 'TEXT'],
  ['last_operation', 'TEXT'],
  ['admission_attempt', 'INTEGER NOT NULL DEFAULT 0'],
  ['admission_op', 'TEXT'],
  ['cancel_attempt', 'INTEGER NOT NULL DEFAULT 0'],
  ['cancel_op', 'TEXT'],
  ['remove_attempt', 'INTEGER NOT NULL DEFAULT 0'],
  ['remove_op', 'TEXT'],
  ['previous_removed_at', 'TEXT'],
  ['refs_saved_at', 'TEXT'],
  ['ledger_forgotten_at', 'TEXT'],
  ['cancel_result', 'TEXT'],
  ['remove_result', 'TEXT'],
  ['drain_until', 'INTEGER'],
  ['drain_target', 'TEXT'],
];

/** States of a move that is not finished: one per site (the unique index of the move ledger). */
export const UNFINISHED_STATES: readonly MoveState[] = [
  'copying',
  'verifying',
  'switching',
  'finishing',
  'stopped',
  'failed',
  'cancelling',
];

/** States in which an operation works on the move. */
export const RUNNING_STATES: readonly MoveState[] = ['copying', 'verifying', 'switching', 'finishing'];

/** What stopped a run: fixed texts only (no bucket, key, path or provider text). */
export interface RunError {
  step: MoveStep;
  code: string;
  message: string;
  at: string;
  attempts: number;
}

export interface RunWarning {
  code: string;
  message: string;
}

export interface MoveRun extends MoveRecord {
  pausePublishing: boolean;
  createdTarget: boolean;
  fencedAt: string | null;
  committedAt: string | null;
  sweptAt: string | null;
  finishedAt: string | null;
  previousState: 'kept' | 'removing' | 'removed' | null;
  error: RunError | null;
  warnings: RunWarning[];
  lastOperation: string | null;
  /** How many times an operation was admitted for the move (each run's operation is admitted anew). */
  admissionAttempt: number;
  /** The operation admitted last, once recorded: it claims the row when it starts. */
  admissionOp: string | null;
  /** The `site.cancel-storage-move` that works on the cancel (it claimed the row last). */
  cancelOperation: string | null;
  /** The `site.remove-old-storage` that works on the removal of this move's old copy. */
  removeOperation: string | null;
  previousRemovedAt: string | null;
  /**
   * When the per-object rows, the target's keys before the move and the saved refs were deleted: only as the
   * move ended (done or cancelled). After it nothing may be deleted by them: a cancel refuses.
   */
  ledgerForgottenAt: string | null;
}

/** One kept old copy per site at most: a move that would leave a second one cannot end. */
const ONE_KEPT_COPY = `CREATE UNIQUE INDEX IF NOT EXISTS storage_moves_previous ON storage_moves (site)
  WHERE previous_state IN ('kept', 'removing')`;

/** Adds the run columns a `storage_moves` table lacks, and the one-kept-copy index. */
export function ensureRunColumns(db: DatabaseSync): void {
  const have = new Set((db.prepare('PRAGMA table_info(storage_moves)').all() as Row[]).map((row) => String(row.name)));
  for (const [name, type] of RUN_COLUMNS) {
    if (!have.has(name)) db.exec(`ALTER TABLE storage_moves ADD COLUMN ${name} ${type}`);
  }
  db.exec(ONE_KEPT_COPY);
}

/** The done move whose old copy is kept (or being removed), or null. */
export function keptRun(db: DatabaseSync, site: string): MoveRun | null {
  const sql = "SELECT * FROM storage_moves WHERE site = ? AND previous_state IN ('kept', 'removing')";
  const row = db.prepare(sql).get(site) as Row | undefined;
  return row ? runOf(row) : null;
}

const parsed = <T>(value: unknown, fallback: T): T => (typeof value === 'string' ? (JSON.parse(value) as T) : fallback);

function runOf(row: Row): MoveRun {
  return {
    ...moveOf(row),
    pausePublishing: Number(row.pause_publishing) === 1,
    createdTarget: Number(row.created_target) === 1,
    fencedAt: textOrNull(row.fenced_at),
    committedAt: textOrNull(row.committed_at),
    sweptAt: textOrNull(row.swept_at),
    finishedAt: textOrNull(row.finished_at),
    previousState: textOrNull(row.previous_state) as MoveRun['previousState'],
    error: parsed<RunError | null>(row.error, null),
    warnings: parsed<RunWarning[]>(row.warnings, []),
    lastOperation: textOrNull(row.last_operation),
    admissionAttempt: Number(row.admission_attempt ?? 0),
    admissionOp: textOrNull(row.admission_op),
    cancelOperation: textOrNull(row.cancel_op),
    removeOperation: textOrNull(row.remove_op),
    previousRemovedAt: textOrNull(row.previous_removed_at),
    ledgerForgottenAt: textOrNull(row.ledger_forgotten_at),
  };
}

const IN_UNFINISHED = `state IN (${UNFINISHED_STATES.map((state) => `'${state}'`).join(', ')})`;
const IN_RUNNING = `state IN (${RUNNING_STATES.map((state) => `'${state}'`).join(', ')})`;

export function readRun(db: DatabaseSync, id: string): MoveRun | null {
  const row = db.prepare('SELECT * FROM storage_moves WHERE id = ?').get(id) as Row | undefined;
  return row ? runOf(row) : null;
}

/** The site's unfinished move, or null. */
export function unfinishedRun(db: DatabaseSync, site: string): MoveRun | null {
  const row = db.prepare(`SELECT * FROM storage_moves WHERE site = ? AND ${IN_UNFINISHED}`).get(site);
  return row ? runOf(row as Row) : null;
}

/** The site's unfinished move, else its latest one; null when it never moved. */
export function currentRun(db: DatabaseSync, site: string): MoveRun | null {
  const unfinished = unfinishedRun(db, site);
  if (unfinished) return unfinished;
  const latest = 'SELECT * FROM storage_moves WHERE site = ? ORDER BY started_at DESC, rowid DESC LIMIT 1';
  const row = db.prepare(latest).get(site) as Row | undefined;
  return row ? runOf(row) : null;
}

/** Sets how the move treats publishing, once, as it is created. */
export function setPausePublishing(db: DatabaseSync, id: string, on: boolean): void {
  run(db, 'UPDATE storage_moves SET pause_publishing = ? WHERE id = ?', Number(on), id);
}

export interface Claim {
  operation: string;
  /** The admission the operation was submitted for: only the latest one may claim the row. */
  attempt: number;
  state: MoveState;
  step: MoveStep;
}

/**
 * Makes the operation the one that works on the move, from a state it may go on from, when it was admitted
 * by the latest admission; answers whether it did. A stopped or failed run goes on in the state its step had.
 */
export function claimRun(db: DatabaseSync, id: string, claim: Claim): boolean {
  const sql = `UPDATE storage_moves SET last_operation = ?, state = ?, step = ?, error = NULL, updated_at = ?
    WHERE id = ? AND admission_attempt = ? AND ${IN_UNFINISHED} AND state != 'cancelling'`;
  return run(db, sql, claim.operation, claim.state, claim.step, now(), id, claim.attempt) === 1;
}

/** Reserves the next admission of the move; answers its number. */
export function reserveAdmission(db: DatabaseSync, id: string, attempt: number): number {
  run(db, 'UPDATE storage_moves SET admission_attempt = ?, updated_at = ? WHERE id = ?', attempt, now(), id);
  return attempt;
}

/** Records the operation of an admission, unless a later admission was reserved meanwhile. */
export function recordAdmission(db: DatabaseSync, id: string, attempt: number, operation: string): boolean {
  const sql = 'UPDATE storage_moves SET admission_op = ? WHERE id = ? AND admission_attempt = ?';
  return run(db, sql, operation, id, attempt) === 1;
}

/**
 * The state and step of a run its operation still works on: only from a running state (a run that recovery
 * settled, or a move being cancelled or ended, is never brought back).
 */
export function setRunState(db: DatabaseSync, id: string, operation: string, state: MoveState, step: MoveStep) {
  const sql = `UPDATE storage_moves SET state = ?, step = ?, updated_at = ?
    WHERE id = ? AND last_operation = ? AND ${IN_RUNNING}`;
  return run(db, sql, state, step, now(), id, operation) === 1;
}

/** Whether the operation still works on a running move (a cancel or recovery took it from it, or it ended). */
export function runHeld(db: DatabaseSync, id: string, operation: string): boolean {
  const sql = `SELECT 1 FROM storage_moves WHERE id = ? AND last_operation = ? AND ${IN_RUNNING}`;
  return db.prepare(sql).get(id, operation) !== undefined;
}

/** Records that the switch got to `mark` (the fence, the commit or the sweep); the first time stays. */
export function markRun(db: DatabaseSync, id: string, operation: string, mark: 'fenced' | 'committed' | 'swept') {
  const column = `${mark}_at`;
  const sql = `UPDATE storage_moves SET ${column} = COALESCE(${column}, ?), updated_at = ?
    WHERE id = ? AND last_operation = ? AND ${IN_RUNNING}`;
  const at = now();
  return run(db, sql, at, at, id, operation) === 1;
}

export function setCreatedTarget(db: DatabaseSync, id: string): void {
  run(db, 'UPDATE storage_moves SET created_target = 1 WHERE id = ?', id);
}

/** Ends a run its operation worked on as stopped or failed (an error says why). */
export function endRun(db: DatabaseSync, id: string, operation: string, state: 'stopped' | 'failed', error?: RunError) {
  const sql = `UPDATE storage_moves SET state = ?, error = ?, updated_at = ?
    WHERE id = ? AND last_operation = ? AND ${IN_RUNNING}`;
  return run(db, sql, state, error ? JSON.stringify(error) : null, now(), id, operation) === 1;
}

export function addWarning(db: DatabaseSync, id: string, warning: RunWarning): void {
  const known = readRun(db, id)?.warnings ?? [];
  if (known.some((item) => item.code === warning.code)) return;
  const warnings = JSON.stringify([...known, warning]);
  run(db, 'UPDATE storage_moves SET warnings = ?, updated_at = ? WHERE id = ?', warnings, now(), id);
}

const FINISH_SQL = `UPDATE storage_moves SET state = 'done', previous_state = 'kept', finished_at = ?, updated_at = ?
  WHERE id = ? AND last_operation = ? AND state = 'finishing'`;

/** A move back ends the old copy it moved onto: that place is the site's storage again, not an old copy. */
const RETURNED_SQL = `UPDATE storage_moves SET previous_state = NULL, updated_at = ?
  WHERE site = ? AND previous_state = 'kept' AND from_target = ? AND id != ?`;

/**
 * The move is done: the place it left is the kept old copy (after a move back, instead of the one it moved
 * onto), and the per-object rows go (the counters on the move row stay). One transaction.
 */
export function finishRun(db: DatabaseSync, id: string, operation: string): boolean {
  db.exec('SAVEPOINT finish_move');
  try {
    const finished = finishWrites(db, id, operation);
    db.exec('RELEASE finish_move');
    return finished;
  } catch (error) {
    db.exec('ROLLBACK TO finish_move; RELEASE finish_move');
    throw error;
  }
}

function finishWrites(db: DatabaseSync, id: string, operation: string): boolean {
  const move = readRun(db, id);
  if (move?.state !== 'finishing' || move.lastOperation !== operation) return false;
  const at = now();
  run(db, RETURNED_SQL, at, move.site, move.toTarget, id);
  if (run(db, FINISH_SQL, at, at, id, operation) !== 1) return false;
  forgetObjects(db, id);
  return true;
}

/** The per-object rows of a move that has ended (done or cancelled), and when they went. */
export function forgetObjects(db: DatabaseSync, id: string): void {
  run(db, 'UPDATE storage_moves SET ledger_forgotten_at = COALESCE(ledger_forgotten_at, ?) WHERE id = ?', now(), id);
  run(db, 'DELETE FROM storage_move_ref_writes WHERE move_id = ?', id);
  run(db, 'DELETE FROM storage_move_objects WHERE move_id = ?', id);
  run(db, 'DELETE FROM storage_move_target_keys WHERE move_id = ?', id);
  run(db, 'DELETE FROM storage_move_saved_refs WHERE move_id = ?', id);
}

/** Recovery: the run of an operation whose process is gone failed; answers whether a run was changed. */
export function settleInterrupted(db: DatabaseSync, site: string, operation: string, error: RunError): boolean {
  const sql = `UPDATE storage_moves SET state = 'failed', error = ?, updated_at = ?
    WHERE site = ? AND last_operation = ? AND ${IN_RUNNING}`;
  return run(db, sql, JSON.stringify(error), now(), site, operation) === 1;
}

/**
 * Whether a move of this site onto `target` is recorded and not finished (a stopped or failed one goes on
 * from the copy it made there), or `target` is the site's kept old copy (a move back goes onto it; one being
 * removed is still its own, and the move back is refused for that): what lets a bucket holding this site's
 * own copy pass the target check.
 */
export function moveRecordedOnto(db: DatabaseSync, site: string, target: string): boolean {
  const sql = `SELECT 1 FROM storage_moves WHERE site = ? AND ((to_target = ? AND ${IN_UNFINISHED})
    OR (from_target = ? AND previous_state IN ('kept', 'removing'))) LIMIT 1`;
  return db.prepare(sql).get(site, target, target) !== undefined;
}
