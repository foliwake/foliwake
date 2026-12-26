// The work of a `site.cancel-storage-move` operation (../../../operations/storage-move/cancel.ts): a move
// that was not committed is undone, in an order that can run again from any point:
//   restore  the state binding points at the site's storage again, if the move had fenced it (under the
//            site's locks); a move back's refs of the old copy are put back as they were
//   delete   every object the move added to the storage it was moving to, then its `site.json` (or the
//            folder the move made); objects that storage held before the move stay, and keys of a media catalog,
//            by which it is never used again. A storage that does not answer is left as it is
// Then the move is `cancelled` (with what was done) and its per-object rows go. Before anything: the storage
// it was moving to must still be only this move's copy (no site uses it, its `site.json` names this site),
// and the move's record of what that storage held before must still be there. The operation claims the row
// first and checks right before each write is sent that it still holds it.
import { removeAdded, removeTargetRecord } from '../../../operations/storage-move/cancel.js';
import { deletingWithDrain, waitForDrain } from '../../../operations/storage-move/drain.js';
import { forgetObjects, type MoveRun, readRun } from '../../../operations/storage-move/move-runs.js';
import { type MoveStore, withMoveStore } from '../../../operations/storage-move/move-store.js';
import { restoreTargetRefs } from '../../../operations/storage-move/saved-refs.js';
import { FileLockBusy, withFileLock } from '../../../shared/file-lock.js';
import { inTransaction } from '../../../shared/sqlite-transaction.js';
import { StateLockedError } from '../../../shared/state-lock.js';
import { restoreState } from '../../../sites/binding-rebind.js';
import { withStateLease } from '../../../sources/snapshots.js';
import { deployLockOf } from '../../code/deploy-operation.js';
import { refusal } from '../../errors.js';
import type { Handler, Work, WorkContext } from '../../operations/executor.js';
import type { Step } from '../../operations/schemas.js';
import { storageError, storageRefusal } from './errors.js';
import { reachedTarget, refuseTargetTaken } from './previous.js';
import { switchFacts } from './move-reconcile.js';
import { CANCEL_SIDE, claimSide, sideEndTestHooks, stillHolds } from './side-claim.js';
import { type CancelStorageMoveResult, sideWork } from './side-schemas.js';

const OWNER_ONLY = "Only the installation's owner may cancel a move of a site's storage.";

/** The steps of a cancel, `current` running (null: all done). */
function stepsAt(current: 'restore' | 'delete' | null): Step[] {
  const at = current === 'restore' ? 0 : current === 'delete' ? 1 : 2;
  return ['restore', 'delete'].map((name, index) => ({
    name,
    state: index < at ? 'succeeded' : index === at ? 'running' : 'pending',
  }));
}

/**
 * The commit is written after all (the cancel's acceptance read it was not): the move goes on as failed, its
 * commit recorded, so a resume finishes it; the cancel is refused.
 */
function reopenCommitted(store: MoveStore, run: MoveRun, operation: string): never {
  const sql = `UPDATE storage_moves SET state = 'failed', step = 'switch', error = ?, updated_at = ?,
    fenced_at = COALESCE(fenced_at, ?), committed_at = COALESCE(committed_at, ?)
    WHERE id = ? AND state = 'cancelling' AND cancel_op = ?`;
  const { code, message } = storageError('STORAGE_MOVE_NOT_CANCELLABLE');
  const at = new Date().toISOString();
  const error = JSON.stringify({ step: 'switch', code, message, at, attempts: 1 });
  store.db.prepare(sql).run(error, at, at, at, run.id, operation);
  throw storageRefusal('STORAGE_MOVE_NOT_CANCELLABLE');
}

/** Runs `fn` under the site's deploy lock and state lease (every writer holds one of them). */
async function underSiteLocks<T>(work: WorkContext, fn: () => Promise<T>): Promise<T> {
  const { settings } = work;
  const waitMs = settings.lockWaitMs ?? 60_000;
  try {
    const leased = () => withStateLease(settings, 'cancel storage move', () => new Date(), fn);
    return await withFileLock(deployLockOf(settings.stateDir), leased, { waitMs });
  } catch (error) {
    if (error instanceof FileLockBusy || error instanceof StateLockedError) throw storageRefusal('STORAGE_MOVE_BUSY');
    throw error;
  }
}

/** Points the state binding at the site's storage again when the move had fenced it; answers whether. */
async function restoreBinding(work: WorkContext, store: MoveStore, run: MoveRun, holds: () => void) {
  const facts = await switchFacts(work.runtime, run);
  if (facts.committed) reopenCommitted(store, run, work.operation.id);
  if (!facts.fenced) return false;
  return underSiteLocks(work, async () => {
    holds();
    if ((await switchFacts(work.runtime, run)).committed) reopenCommitted(store, run, work.operation.id);
    const site = { id: run.site, stateDir: work.settings.stateDir };
    const back = { from: run.fromTarget, to: run.toTarget };
    return (await restoreState(site, back, `move-${run.id}`)) === 'restored';
  });
}

/**
 * The move is cancelled with what was done, and only then its per-object rows go; only while this operation
 * still works on it.
 */
function endCancel(store: MoveStore, run: MoveRun, operation: string, result: CancelStorageMoveResult): void {
  const sql = `UPDATE storage_moves SET state = 'cancelled', cancel_result = ?, finished_at = ?, updated_at = ?
    WHERE id = ? AND state = 'cancelling' AND cancel_op = ?`;
  inTransaction(store.db, () => {
    const at = new Date().toISOString();
    const changes = store.db.prepare(sql).run(JSON.stringify(result), at, at, run.id, operation).changes;
    if (Number(changes) !== 1) {
      throw storageRefusal('STORAGE_MOVE_CLAIM_LOST');
    }
    forgetObjects(store.db, run.id);
  });
}

/** Refused, nothing touched, when the move's record of what its target held before is gone. */
function requireBaseline(run: MoveRun): void {
  if (run.ledgerForgottenAt) throw storageRefusal('STORAGE_MOVE_NOT_CANCELLABLE');
}

async function undo(work: WorkContext, store: MoveStore, run: MoveRun): Promise<CancelStorageMoveResult> {
  const holds = () => stillHolds(store.db, CANCEL_SIDE, run.id, work);
  work.steps(stepsAt('restore'));
  requireBaseline(run);
  await refuseTargetTaken(work.runtime, run);
  const bindingRestored = await restoreBinding(work, store, run, holds);
  const reached = await reachedTarget(work.runtime, run);
  if (reached === null) return ended(work, store, run, { ...NOTHING_UNDONE, bindingRestored, destinationLeft: true });
  const { target, place } = reached;
  const refs = run.ontoPrevious ? await restoreTargetRefs(store.db, run.id, place, holds) : NO_REFS;
  work.steps(stepsAt('delete'));
  // Deletes of an earlier cancel that stopped may still land: none of ours before they can't.
  await waitForDrain(store.db, run.id);
  const deleted = await deletingWithDrain(store.db, run.id, 'to', async () => {
    const removed = await removeAdded(store.db, run.id, place, holds);
    // The kept old copy's own `site.json` stays: it is still the site's old copy.
    if (!run.ontoPrevious) await removeTargetRecord(target, place, holds);
    return removed;
  });
  const undone = { deleted, refsRestored: refs.restored, refsLeftChanged: refs.changed };
  return ended(work, store, run, { ...undone, bindingRestored, destinationLeft: false });
}

const NOTHING_UNDONE = { deleted: 0, refsRestored: 0, refsLeftChanged: 0 };

type Undone = Omit<CancelStorageMoveResult, 'site' | 'move'>;

/** Records that the cancel is over, and what it did; only while it is still this operation's. */
async function ended(work: WorkContext, store: MoveStore, run: MoveRun, undone: Undone) {
  const result: CancelStorageMoveResult = { site: run.site, move: run.id, ...undone };
  stillHolds(store.db, CANCEL_SIDE, run.id, work);
  endCancel(store, run, work.operation.id, result);
  await sideEndTestHooks.afterEnd?.('cancel');
  return result;
}

const NO_REFS = { restored: 0, changed: 0 };

async function cancelWork(work: WorkContext, store: MoveStore, moveId: string, attempt: number): Promise<Work> {
  if (!claimSide(store.db, CANCEL_SIDE, moveId, attempt, work.operation.id)) {
    throw storageRefusal('STORAGE_MOVE_NOT_CANCELLABLE');
  }
  const result = await undo(work, store, readRun(store.db, moveId) as MoveRun);
  return { outcome: { state: 'succeeded', result, steps: stepsAt(null), delivery: { state: 'not_required' } } };
}

export const cancelMoveHandler: Handler = async (work) => {
  const input = sideWork.parse(work.input);
  if (!work.grant.installation) throw refusal('INSTALLATION_REQUIRED', 'forbidden', OWNER_ONLY);
  work.cancellable(false);
  return withMoveStore(work.settings.dbPath, (store) => cancelWork(work, store, input.move, input.attempt));
};
