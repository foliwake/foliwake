// A move row as the owner and the site's admins see it (`sites.storageMove`): kinds, counts, times and fixed
// texts, never the bucket or the address. A run whose operation is gone (its lease ran out) and that nobody
// settled yet is `stalled` and shown as failed: Resume settles it first. An operation admitted for a new run
// that has not claimed the row yet makes the move `running` (it is starting), not resumable.
import { type MoveRun, RUNNING_STATES } from '../../../operations/storage-move/move-runs.js';
import { isAbandoned } from '../../operations/recover.js';
import type { OperationRow } from '../../operations/table.js';
import type { MoveView } from './move-schemas.js';

/** Whether the operation is queued or running and its process is not gone. */
export function isLive(operation: OperationRow | null, nowMs = Date.now()): boolean {
  if (!operation) return false;
  return ['queued', 'running'].includes(operation.operation.state) && !isAbandoned(operation, nowMs);
}

/** The operations of a move: the one that claimed the row last, and the one admitted last. */
export interface MoveOperations {
  claimer: OperationRow | null;
  admitted: OperationRow | null;
}

/** An admitted operation that has not claimed the row yet and still runs: the move is starting. */
export function startingWith(run: MoveRun, { admitted }: MoveOperations): OperationRow | null {
  return admitted && admitted.operation.id !== run.lastOperation && isLive(admitted) ? admitted : null;
}

/** Whether no live operation works on a run that says it runs. */
export function isStalled(run: MoveRun, operation: OperationRow | null, nowMs = Date.now()): boolean {
  if (!RUNNING_STATES.includes(run.state)) return false;
  if (!operation) return true;
  const unfinished = ['queued', 'running'].includes(operation.operation.state);
  return !unfinished || isAbandoned(operation, nowMs);
}

function stateOf(run: MoveRun, operation: OperationRow | null, stalled: boolean): MoveView['state'] {
  if (stalled) return 'failed';
  if (run.state === 'copying' || run.state === 'verifying' || run.state === 'switching') {
    return operation?.operation.cancelRequested ? 'stopping' : 'running';
  }
  return run.state;
}

export function moveViewOf(run: MoveRun, operations: MoveOperations): MoveView {
  const starting = startingWith(run, operations);
  const operation = starting ?? operations.claimer ?? operations.admitted;
  const stalled = !starting && isStalled(run, operation);
  const state = starting ? 'running' : stateOf(run, operation, stalled);
  const stoppable = !starting && state === 'running' && operation?.operation.cancellable === true;
  return {
    id: run.id,
    state,
    step: run.step,
    from: { kind: run.from.kind },
    to: { kind: run.to.kind },
    objects: { total: run.objectsTotal, copied: run.objectsCopied, verified: run.objectsVerified },
    bytes: { total: run.bytesTotal, copied: run.bytesCopied },
    pausePublishing: run.pausePublishing,
    startedAt: run.startedAt,
    updatedAt: run.updatedAt,
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
    ...(run.committedAt ? { switchedAt: run.committedAt } : {}),
    operation: operation?.operation.id ?? run.lastOperation,
    stalled,
    can: { stop: stoppable, resume: state === 'stopped' || state === 'failed', cancel: false },
    serving: run.committedAt ? 'to' : 'from',
    ...(run.error ? { error: run.error } : {}),
    ...(run.warnings.length > 0 ? { warnings: run.warnings } : {}),
  };
}
