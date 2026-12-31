// How the cancel of a move and the removal of its old copy get the operation that does the work, the same
// way a move's runs get theirs (./move-admission.ts). Each has its own numbered admissions on the move row
// (`cancel_attempt`, `remove_attempt`) and internal idempotency keys (`move-cancel:<move>:<n>`,
// `move-remove:<move>:<n>`); its rule says, from the move row, whether the work may start (and the write that
// starts it: `cancelling`, `removing`), goes on, has ended, or is refused. Then, in one synchronous write
// transaction on the move row:
//   - start: the rule's write, and the next admission is reserved;
//   - goes on: the latest admission's operation, queued or running and not abandoned, is the answer; one
//     reserved whose operation does not exist yet is submitted again with the same key; otherwise (it ended,
//     or its process is gone) the next admission is reserved, and that one goes on where the last one was;
//   - ended: the operation that did it is the answer (a request retried after it succeeded).
// Only the latest admission's operation may claim the row, and it checks that it still holds it before each
// write (./side-claim.ts): an abandoned but slow operation can never go on.
import type { DatabaseSync } from 'node:sqlite';

import type { Row } from '../../../operations/storage-move/move-ledger-rows.js';
import { rollBack } from '../../../shared/sqlite-transaction.js';
import { withMoveStore } from '../../../operations/storage-move/move-store.js';
import { type CoreFailure } from '../../errors.js';
import { requireGrant } from '../../grants.js';
import { executorOf } from '../../operations/executor-of.js';
import { isAbandoned } from '../../operations/claims.js';
import type { Operation } from '../../operations/schemas.js';
import { type OperationTable, openOperationTable } from '../../operations/table.js';
import type { CoreSite } from '../../runtime.js';
import type { CoreContext } from '../../trpc.js';
import { storageRefusal } from './errors.js';
import type { Side } from './side-claim.js';
import { settleSideWork } from './side-work.js';

/** What the rule finds on the row: `start` with the write that starts the work, or a refusal (thrown). */
export type Phase = { start: (db: DatabaseSync) => void } | 'going' | 'ended';

/** The rule of a side: read on the move row, in the admission's transaction (the table is the operations'). */
export type SideRule = (row: Row, db: DatabaseSync, table: OperationTable) => Phase;

const keyOf = (side: Side, moveId: string, attempt: number): string => `${side.prefix}${moveId}:${attempt}`;

type Decision = { operation: Operation } | { attempt: number };

function latest(table: OperationTable, side: Side, row: Row, attempt: number) {
  if (attempt === 0) return null;
  const found = table.byKey(String(row.site), side.kind, keyOf(side, String(row.id), attempt))?.row ?? null;
  if (!found) return null;
  const live = ['queued', 'running'].includes(found.operation.state) && !isAbandoned(found, Date.now());
  return { row: found, live };
}

function reserve(db: DatabaseSync, side: Side, moveId: string, attempt: number): Decision {
  db.prepare(`UPDATE storage_moves SET ${side.attempt} = ? WHERE id = ?`).run(attempt, moveId);
  return { attempt };
}

/** The operation that did the side's work (it claimed the row last); refused when there is none. */
function endedWith(table: OperationTable, side: Side, row: Row, refusal: () => CoreFailure): Decision {
  const id = row[side.op];
  const operation = typeof id === 'string' ? table.get(String(row.site), id)?.operation : undefined;
  if (!operation) throw refusal();
  return { operation };
}

interface Decide {
  side: Side;
  rule: SideRule;
  site: string;
  moveId: string;
  /** The refusal when the side ended without an operation of its own. */
  refusal: () => CoreFailure;
}

function decide(db: DatabaseSync, table: OperationTable, { side, rule, site, moveId, refusal }: Decide): Decision {
  const row = db.prepare('SELECT * FROM storage_moves WHERE id = ? AND site = ?').get(moveId, site) as Row | undefined;
  if (!row) throw storageRefusal('STORAGE_MOVE_UNKNOWN');
  const attempt = Number(row[side.attempt] ?? 0);
  const phase = rule(row, db, table);
  if (phase === 'ended') return endedWith(table, side, row, refusal);
  if (phase !== 'going') {
    phase.start(db);
    return reserve(db, side, moveId, attempt + 1);
  }
  const last = latest(table, side, row, attempt);
  if (last?.live) return { operation: last.row.operation };
  if (attempt > 0 && last === null) return { attempt };
  return reserve(db, side, moveId, attempt + 1);
}

function decideAtomically(db: DatabaseSync, table: OperationTable, decision: Decide): Decision {
  db.exec('BEGIN IMMEDIATE');
  try {
    const decided = decide(db, table, decision);
    db.exec('COMMIT');
    return decided;
  } catch (error) {
    rollBack(db);
    throw error;
  }
}

/** A test seam, never set by the engine: runs after the decision is committed, before the submission. */
export const sideAdmissionTestHooks: { afterDecide?: () => Promise<void> } = {};

/** The operation that does the side's work for the move now: the live one, or a newly admitted one. */
export async function admitSide(ctx: CoreContext, site: CoreSite, decision: Omit<Decide, 'site'>) {
  // An earlier operation whose process is gone is settled first: no dead work stays `running`.
  await settleSideWork(ctx, site);
  const { dbPath } = await ctx.runtime.siteSettings(site.id);
  const table = await openOperationTable(dbPath);
  let decided: Decision;
  try {
    const full = { ...decision, site: site.id };
    decided = await withMoveStore(dbPath, ({ db }) => decideAtomically(db, table, full));
  } finally {
    table.close();
  }
  if ('operation' in decided) return decided.operation;
  await sideAdmissionTestHooks.afterDecide?.();
  const { side, moveId } = decision;
  const input = { site: site.id, move: moveId, attempt: decided.attempt };
  const grant = requireGrant(ctx.grant);
  const submission = { runtime: ctx.runtime, grant, site, kind: side.kind, input };
  return executorOf(ctx.runtime).submit({ ...submission, idempotencyKey: keyOf(side, moveId, decided.attempt) });
}
