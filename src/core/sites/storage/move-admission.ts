// How a move gets the operation that runs it, for its first run and every resume alike. Each admission has a
// number on the move row and an internal idempotency key, `move-admit:<move>:<number>`, which no client can
// send (the schemas refuse that prefix):
//   - the latest admission's operation, queued or running and not abandoned, is the answer;
//   - an admission reserved whose operation does not exist yet (its submission is in progress, or its
//     submitter died first) is submitted again with the same key: the executor answers the one operation;
//   - otherwise (none yet, or the last one ended or was abandoned) the next number is reserved.
// A move that has ended (done, cancelled) admits nothing: the operation of its last run is the answer, so a
// request retried after it succeeded gets that operation back. A move being cancelled admits nothing either.
// The decision is one synchronous write transaction on the move row. The submission uses the operations
// table's own connection, so it follows the transaction; the operation is then recorded on the row unless a
// later admission was reserved meanwhile. Only the latest admission's operation may claim the row.
import type { DatabaseSync } from 'node:sqlite';

import { rollBack } from '../../../shared/sqlite-transaction.js';
import { UNFINISHED_STATES, recordAdmission, reserveAdmission } from '../../../operations/storage-move/move-runs.js';
import type { MoveState } from '../../../operations/storage-move/records.js';
import { withMoveStore } from '../../../operations/storage-move/move-store.js';
import { requireGrant } from '../../grants.js';
import { executorOf } from '../../operations/executor-of.js';
import { isAbandoned } from '../../operations/claims.js';
import type { Operation } from '../../operations/schemas.js';
import { type OperationTable, openOperationTable } from '../../operations/table.js';
import type { CoreSite } from '../../runtime.js';
import type { CoreContext } from '../../trpc.js';
import { storageRefusal } from './errors.js';

/** The prefix of the internal keys; a client's idempotency key may not start with it. */
export const ADMISSION_PREFIX = 'move-admit:';

export const admissionKey = (moveId: string, attempt: number): string => `${ADMISSION_PREFIX}${moveId}:${attempt}`;

type Decision = { operation: Operation } | { attempt: number };

const LIVE = ['queued', 'running'];

/** The admission's operation if it exists; whether it still runs (not ended, not abandoned). */
export function admitted(table: OperationTable, site: string, moveId: string, attempt: number) {
  if (attempt === 0) return null;
  const row = table.byKey(site, 'site.move-storage', admissionKey(moveId, attempt))?.row ?? null;
  if (!row) return null;
  const live = LIVE.includes(row.operation.state) && !isAbandoned(row, Date.now());
  return { row, live };
}

const MOVE_SQL = 'SELECT state, admission_attempt, last_operation FROM storage_moves WHERE id = ? AND site = ?';

/** A finished move admits nothing: its last run's operation is the answer (a retried request that succeeded). */
function finishedRun(table: OperationTable, site: string, lastOperation: unknown): Decision {
  const operation = typeof lastOperation === 'string' ? table.get(site, lastOperation)?.operation : undefined;
  if (!operation) throw storageRefusal('STORAGE_MOVE_NOT_RESUMABLE');
  return { operation };
}

function decide(db: DatabaseSync, table: OperationTable, site: string, moveId: string): Decision {
  const row = db.prepare(MOVE_SQL).get(moveId, site);
  if (!row) throw storageRefusal('STORAGE_MOVE_UNKNOWN');
  if (!UNFINISHED_STATES.includes(row.state as MoveState)) return finishedRun(table, site, row.last_operation);
  // A move being cancelled runs no more (the cancel's own operation works on it).
  if (row.state === 'cancelling') throw storageRefusal('STORAGE_MOVE_NOT_RESUMABLE');
  const attempt = Number(row.admission_attempt);
  const last = admitted(table, site, moveId, attempt);
  if (last?.live) return { operation: last.row.operation };
  if (attempt > 0 && last === null) return { attempt };
  return { attempt: reserveAdmission(db, moveId, attempt + 1) };
}

/** The decision, in one synchronous write transaction on the move row. */
function decideAtomically(db: DatabaseSync, table: OperationTable, site: string, moveId: string): Decision {
  db.exec('BEGIN IMMEDIATE');
  try {
    const decision = decide(db, table, site, moveId);
    db.exec('COMMIT');
    return decision;
  } catch (error) {
    rollBack(db);
    throw error;
  }
}

function submit(ctx: CoreContext, site: CoreSite, move: string, attempt: number): Promise<Operation> {
  const grant = requireGrant(ctx.grant);
  const input = { site: site.id, move, attempt };
  const submission = { runtime: ctx.runtime, grant, site, kind: 'site.move-storage' as const, input };
  return executorOf(ctx.runtime).submit({ ...submission, idempotencyKey: admissionKey(move, attempt) });
}

/** The operation that runs the move now: the live one, or a newly admitted one. */
export async function admitMove(ctx: CoreContext, site: CoreSite, moveId: string): Promise<Operation> {
  const { dbPath } = await ctx.runtime.siteSettings(site.id);
  const table = await openOperationTable(dbPath);
  let decision: Decision;
  try {
    decision = await withMoveStore(dbPath, ({ db }) => decideAtomically(db, table, site.id, moveId));
  } finally {
    table.close();
  }
  if ('operation' in decision) return decision.operation;
  const { attempt } = decision;
  const operation = await submit(ctx, site, moveId, attempt);
  await withMoveStore(dbPath, ({ db }) => recordAdmission(db, moveId, attempt, operation.id));
  return operation;
}
