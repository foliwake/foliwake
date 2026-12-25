// The work of a `site.remove-old-storage` operation (../../../operations/storage-move/remove-previous.ts):
//   check   the old storage is no site's storage, and its `site.json` names this site there (else nothing
//           is deleted and the old copy stays kept: STORAGE_PREVIOUS_FOREIGN)
//   delete  every object, `site.json` last; a folder on this server's disk is removed whole
//           (keys of a media catalog stay: ../../../operations/storage-move/protected-keys.ts)
// Then the old copy is `removed`. A removal that stopped while deleting stays `removing` and goes on when
// asked again. The operation claims the row first and checks before each delete that it still holds it.
import { type MoveRun, readRun } from '../../../operations/storage-move/move-runs.js';
import { type MoveStore, withMoveStore } from '../../../operations/storage-move/move-store.js';
import { emptyOldCopy, oldCopyOf } from '../../../operations/storage-move/remove-previous.js';
import { deletingWithDrain, waitForDrain } from '../../../operations/storage-move/drain.js';
import { refusal, toCoreFailure } from '../../errors.js';
import type { Handler, Work, WorkContext } from '../../operations/executor.js';
import type { Step } from '../../operations/schemas.js';
import { storageRefusal } from './errors.js';
import { runPlace } from './move-places.js';
import { refusePreviousInUse } from './previous.js';
import { REMOVE_SIDE, claimSide, sideEndTestHooks, stillHolds } from './side-claim.js';
import { type RemovePreviousStorageResult, sideWork } from './side-schemas.js';

const OWNER_ONLY = "Only the installation's owner may remove a site's old storage copy.";

function stepsAt(current: 'check' | 'delete' | null): Step[] {
  const at = current === 'check' ? 0 : current === 'delete' ? 1 : 2;
  return ['check', 'delete'].map((name, index) => ({
    name,
    state: index < at ? 'succeeded' : index === at ? 'running' : 'pending',
  }));
}

/**
 * Writes the old copy's state (`removed` with what was done), only while this operation still works on its
 * removal.
 */
function setPrevious(store: MoveStore, run: MoveRun, operation: string, result: RemovePreviousStorageResult | null) {
  const state = result ? 'removed' : 'kept';
  const removedAt = result ? new Date().toISOString() : null;
  const sql = `UPDATE storage_moves SET previous_state = ?, previous_removed_at = ?, remove_result = ?,
    updated_at = ? WHERE id = ? AND previous_state = 'removing' AND remove_op = ?`;
  const values = [state, removedAt, result ? JSON.stringify(result) : null, new Date().toISOString()] as const;
  return Number(store.db.prepare(sql).run(...values, run.id, operation).changes) === 1;
}

/** The checks before any delete; a refusal leaves the old copy kept, untouched. */
async function checkOldCopy(work: WorkContext, store: MoveStore, run: MoveRun) {
  try {
    await refusePreviousInUse(work.runtime, run);
    const { target, place } = await runPlace(work.runtime, run, 'from');
    const copy = await oldCopyOf(target, place);
    if (copy === 'foreign') throw storageRefusal('STORAGE_PREVIOUS_FOREIGN');
    return { target, place, copy };
  } catch (error) {
    if (toCoreFailure(error).coreError.code === 'STORAGE_PREVIOUS_FOREIGN') {
      setPrevious(store, run, work.operation.id, null);
    }
    throw error;
  }
}

async function remove(work: WorkContext, store: MoveStore, run: MoveRun): Promise<RemovePreviousStorageResult> {
  const holds = () => stillHolds(store.db, REMOVE_SIDE, run.id, work);
  work.steps(stepsAt('check'));
  const { target, place, copy } = await checkOldCopy(work, store, run);
  work.steps(stepsAt('delete'));
  // Deletes of an earlier removal that stopped may still land: none of ours before they can't.
  await waitForDrain(store.db, run.id);
  const empty = () => emptyOldCopy(target, place, holds);
  const deleted = copy === 'ours' ? await deletingWithDrain(store.db, run.id, 'from', empty) : 0;
  const result = { site: run.site, move: run.id, kind: run.from.kind, deleted };
  holds();
  if (!setPrevious(store, run, work.operation.id, result)) throw storageRefusal('STORAGE_MOVE_CLAIM_LOST');
  await sideEndTestHooks.afterEnd?.('remove');
  return result;
}

async function removeWork(work: WorkContext, store: MoveStore, moveId: string, attempt: number): Promise<Work> {
  if (!claimSide(store.db, REMOVE_SIDE, moveId, attempt, work.operation.id))
    throw storageRefusal('STORAGE_NO_PREVIOUS');
  const result = await remove(work, store, readRun(store.db, moveId) as MoveRun);
  return { outcome: { state: 'succeeded', result, steps: stepsAt(null), delivery: { state: 'not_required' } } };
}

export const removePreviousHandler: Handler = async (work) => {
  const input = sideWork.parse(work.input);
  if (!work.grant.installation) throw refusal('INSTALLATION_REQUIRED', 'forbidden', OWNER_ONLY);
  work.cancellable(false);
  return withMoveStore(work.settings.dbPath, (store) => removeWork(work, store, input.move, input.attempt));
};
