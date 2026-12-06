// `sites.cancelStorageMove`: cancels a stopped or failed move before its commit (the installation's owner
// only). A run whose process is gone is settled by recovery first; a move whose run is live (or starting) is
// refused, and so is one the site was switched over to (Move back is the way back then). The move row turns
// `cancelling` and the `site.cancel-storage-move` operation undoes it (./cancel-handler.ts); a cancel that
// stopped is cancelled again, and goes on where it was. No run of the move starts while it is cancelled.
import type { DatabaseSync } from 'node:sqlite';
import type { z } from 'zod';

import type { Row } from '../../../operations/storage-move/move-ledger-rows.js';
import { RUNNING_STATES } from '../../../operations/storage-move/move-runs.js';
import type { MoveState } from '../../../operations/storage-move/records.js';
import type { OperationTable } from '../../operations/table.js';
import type { CoreContext } from '../../trpc.js';
import { storageRefusal } from './errors.js';
import { requireMovable } from './move.js';
import { admitted } from './move-admission.js';
import { settledRun } from './move-control.js';
import { switchFacts } from './move-reconcile.js';
import { refuseTargetTaken } from './previous.js';
import { type Phase, type SideRule, admitSide } from './side-admission.js';
import { CANCEL_SIDE } from './side-claim.js';
import type { cancelStorageMoveInput } from './side-schemas.js';

const notCancellable = () => storageRefusal('STORAGE_MOVE_NOT_CANCELLABLE');

/** No run of the move is live: the latest admission's operation ended, or it is the run that stopped. */
function noLiveRun(row: Row, table: OperationTable): boolean {
  const latest = admitted(table, String(row.site), String(row.id), Number(row.admission_attempt));
  return !latest?.live || latest.row.operation.id === row.last_operation;
}

/** Stopped or failed, or recorded with no run that ever claimed it; no run live; never committed. */
function cancellableNow(row: Row, table: OperationTable): boolean {
  if (row.committed_at || !noLiveRun(row, table)) return false;
  const state = String(row.state) as MoveState;
  if (state === 'stopped' || state === 'failed') return true;
  return RUNNING_STATES.includes(state) && row.last_operation === null;
}

function startCancel(db: DatabaseSync, moveId: string): void {
  db.prepare("UPDATE storage_moves SET state = 'cancelling', updated_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    moveId,
  );
}

/** The rule of a cancel on the move row (in the admission's transaction). */
const cancelRule: SideRule = (row, _db, table): Phase => {
  if (row.state === 'cancelled') return 'ended';
  if (row.state === 'cancelling') return 'going';
  if (!cancellableNow(row, table)) throw notCancellable();
  return { start: (db) => startCancel(db, String(row.id)) };
};

export async function cancelStorageMove(ctx: CoreContext, input: z.output<typeof cancelStorageMoveInput>) {
  const { site, current } = await requireMovable(ctx, input.site);
  const { run } = await settledRun(ctx, site, current.dbPath, input.move);
  // The site entry names the new storage (a commit the row may not show yet): only Move back goes back.
  const ended = run.state === 'cancelled' || run.state === 'cancelling';
  if (!ended && (await switchFacts(ctx.runtime, run)).committed) throw notCancellable();
  // The storage it was moving to is still only this move's copy (checked again before any delete).
  if (!ended) await refuseTargetTaken(ctx.runtime, run);
  return admitSide(ctx, site, { side: CANCEL_SIDE, rule: cancelRule, moveId: run.id, refusal: notCancellable });
}
