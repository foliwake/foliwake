// The work of a `site.move-storage` operation: one run of a recorded move, from where its row got to the end
// (../../../operations/storage-move/run.ts). The run takes the move row for its operation first, so a run
// that lost it changes nothing; a stop, a failure and the end are written on the row and on the operation.
import { claimRun, endRun, type MoveRun, readRun } from '../../../operations/storage-move/move-runs.js';
import { type MoveStore, withMoveStore } from '../../../operations/storage-move/move-store.js';
import type { MoveState, MoveStep } from '../../../operations/storage-move/records.js';
import { runMove } from '../../../operations/storage-move/run.js';
import type { MoveContext, RunOutcome } from '../../../operations/storage-move/run-types.js';
import { CoreFailure, type CoreError, refusal, toCoreFailure } from '../../errors.js';

const OWNER_ONLY = "Only the installation's owner may move a site's storage.";
import type { Handler, Work, WorkContext } from '../../operations/executor.js';
import { openOperationTable } from '../../operations/table.js';
import { diagnosticOf } from '../../../operations/storage-move/provider-answer.js';
import { storageRefusal } from './errors.js';
import { movePorts } from './move-ports.js';
import { type SwitchFacts, reconcileRun, switchFacts } from './move-reconcile.js';
import { stepsAt } from './move-steps.js';
import { openPlaces } from './move-places.js';
import { type MoveStorageResult, moveStorageWork } from './move-schemas.js';

/**
 * Where a run of this row starts, by what the site says (the row may lag a crash behind): before the fence
 * from the copy; fenced, from the switch; committed, from the sweep (target refs are never written again).
 */
function startOf(run: MoveRun, facts: SwitchFacts): { state: MoveState; step: MoveStep } {
  if (run.committedAt || facts.committed) return { state: 'finishing', step: 'switch' };
  if (run.fencedAt || facts.fenced) return { state: 'switching', step: 'switch' };
  return { state: 'copying', step: 'copy' };
}

/** Whether another operation still works on the row (its own run, not settled by recovery yet). */
async function heldByOther(work: WorkContext, run: MoveRun): Promise<boolean> {
  if (!run.lastOperation || run.lastOperation === work.operation.id) return false;
  const table = await openOperationTable(work.settings.dbPath);
  try {
    const other = table.get(work.site.id, run.lastOperation);
    return other !== null && ['queued', 'running', 'unknown'].includes(other.operation.state);
  } finally {
    table.close();
  }
}

/** The row, taken for this operation; `resumed` when an earlier operation worked on it. */
async function claim(work: WorkContext, store: MoveStore, moveId: string, attempt: number) {
  const found = readRun(store.db, moveId);
  if (!found || found.site !== work.site.id) throw storageRefusal('STORAGE_MOVE_UNKNOWN');
  if (await heldByOther(work, found)) throw storageRefusal('STORAGE_MOVE_NOT_RESUMABLE');
  const facts = await switchFacts(work.runtime, found);
  const { state, step } = startOf(found, facts);
  const claimed = claimRun(store.db, moveId, { operation: work.operation.id, attempt, state, step });
  if (!claimed) throw storageRefusal('STORAGE_MOVE_NOT_RESUMABLE');
  reconcileRun(store.db, found, work.operation.id, facts);
  const resumed = found.lastOperation !== null && found.lastOperation !== work.operation.id;
  return { run: readRun(store.db, moveId) as MoveRun, resumed };
}

function resultOf(run: MoveRun, outcome: Extract<RunOutcome, { stopped: false }>, resumed: boolean) {
  const result: MoveStorageResult = {
    site: run.site,
    move: run.id,
    from: { kind: run.from.kind },
    to: { kind: run.to.kind },
    ...outcome.totals,
    switchedAt: run.committedAt ?? new Date().toISOString(),
    resumed,
    pausedPublishing: run.pausePublishing,
    caches: outcome.caches,
  };
  return result;
}

/** The move stopped at `step`: the cause's code and fixed text, and how to go on. */
function stoppedAt(step: MoveStep, cause: CoreError, error: unknown): CoreFailure {
  const message =
    `The storage move stopped at step "${step}" (${cause.code}: ${cause.message}) ` +
    'Fix that, then resume the move: it goes on where it was.';
  const coreError: CoreError = { code: 'STORAGE_MOVE_STOPPED', category: cause.category, retryable: true, message };
  return new CoreFailure(coreError, error);
}

async function runClaimed(work: WorkContext, store: MoveStore, run: MoveRun, resumed: boolean): Promise<Work> {
  work.cancellable(!run.fencedAt);
  const places = await openPlaces(work.runtime, run.site, run.from, run.to);
  const ports = movePorts(work, store, run, places);
  const context: MoveContext = { store, run, ports, from: places.from, to: places.to, pass: ports.passOptions };
  const outcome = await runMove(context);
  const now = readRun(store.db, run.id) ?? run;
  if (outcome.stopped) {
    endRun(store.db, run.id, work.operation.id, 'stopped');
    return { outcome: { state: 'cancelled', steps: stepsAt(now.step, 'cancelled') } };
  }
  const result = resultOf(now, outcome, resumed);
  return { outcome: { state: 'succeeded', result, steps: stepsAt(null), delivery: { state: 'not_required' } } };
}

function failRun(work: WorkContext, store: MoveStore, moveId: string, error: unknown): CoreFailure {
  const cause = toCoreFailure(error).coreError;
  const run = readRun(store.db, moveId);
  const step = run?.step ?? 'copy';
  const at = new Date().toISOString();
  endRun(store.db, moveId, work.operation.id, 'failed', {
    step,
    code: cause.code,
    message: cause.message,
    at,
    attempts: 1,
  });
  // Fixed fields only: an error's own text may quote a provider's answer, which may echo a key.
  work.runtime.logDetail(`storage move ${moveId}: ${diagnosticOf(step, error)} ${cause.code}`);
  work.steps(stepsAt(step, 'failed'));
  return stoppedAt(step, cause, error);
}

/** A test seam, never set by the engine: runs as the work starts, before it claims the move row. */
export const moveHandlerTestHooks: { beforeClaim?: () => Promise<void> } = {};

async function moveWork(work: WorkContext, store: MoveStore, moveId: string, attempt: number): Promise<Work> {
  await moveHandlerTestHooks.beforeClaim?.();
  const { run, resumed } = await claim(work, store, moveId, attempt);
  try {
    return await runClaimed(work, store, run, resumed);
  } catch (error) {
    throw failRun(work, store, moveId, error);
  }
}

export const moveStorageHandler: Handler = async (work) => {
  const input = moveStorageWork.parse(work.input);
  // The role was checked again as the work started; the installation's authority is checked here.
  if (!work.grant.installation) throw refusal('INSTALLATION_REQUIRED', 'forbidden', OWNER_ONLY);
  return withMoveStore(work.settings.dbPath, (store) => moveWork(work, store, input.move, input.attempt));
};
