// The two kinds of work beside a move's runs, the cancel and the removal of the old copy: their columns on
// the move row, the claim of the row by the operation admitted last (./side-admission.ts), and the check
// that the operation still holds it before each write. Kept apart from the admission, which submits work:
// the handlers import this module only.
import type { DatabaseSync } from 'node:sqlite';

import type { WorkContext } from '../../operations/executor.js';
import type { OperationKind } from '../../operations/schemas.js';
import { storageRefusal } from './errors.js';

export interface Side {
  kind: Extract<OperationKind, 'site.cancel-storage-move' | 'site.remove-old-storage'>;
  /** The internal key prefix of its admissions. */
  prefix: string;
  /** The columns of the move row: the admission number, and the operation that claimed the row last. */
  attempt: 'cancel_attempt' | 'remove_attempt';
  op: 'cancel_op' | 'remove_op';
  /** The condition (SQL) under which the work goes on: the state the start wrote. */
  going: string;
}

export const CANCEL_SIDE: Side = {
  kind: 'site.cancel-storage-move',
  prefix: 'move-cancel:',
  attempt: 'cancel_attempt',
  op: 'cancel_op',
  going: "state = 'cancelling'",
};

export const REMOVE_SIDE: Side = {
  kind: 'site.remove-old-storage',
  prefix: 'move-remove:',
  attempt: 'remove_attempt',
  op: 'remove_op',
  going: "previous_state = 'removing'",
};

/** Makes the operation the one that works on the side, when it was admitted last and the side goes on. */
export function claimSide(db: DatabaseSync, side: Side, moveId: string, attempt: number, operation: string): boolean {
  const sql = `UPDATE storage_moves SET ${side.op} = ?, updated_at = ? WHERE id = ? AND ${side.attempt} = ?
    AND ${side.going}`;
  return Number(db.prepare(sql).run(operation, new Date().toISOString(), moveId, attempt).changes) === 1;
}

/**
 * Whether the operation still works on the side: it claimed the row last, the side goes on, and recovery did
 * not take its claim. Checked before each write; a run that lost it stops (STORAGE_MOVE_CLAIM_LOST).
 */
export function stillHolds(db: DatabaseSync, side: Side, moveId: string, work: WorkContext): void {
  const sql = `SELECT 1 FROM storage_moves WHERE id = ? AND ${side.op} = ? AND ${side.going}`;
  const holds = db.prepare(sql).get(moveId, work.operation.id) !== undefined;
  if (!holds || work.commitBoundary(db) === 'claim-lost') throw storageRefusal('STORAGE_MOVE_CLAIM_LOST');
}

/** A test seam, never set by the engine: runs after a cancel or a removal recorded its end. */
export const sideEndTestHooks: { afterEnd?: (work: 'cancel' | 'remove') => void | Promise<void> } = {};
