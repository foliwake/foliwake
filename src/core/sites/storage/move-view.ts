// A move row as the owner and the site's admins see it (`sites.storageMove`): kinds, counts, times and fixed
// texts, never the bucket or the address. A run whose operation is gone (its lease ran out) and that nobody
// settled yet is `stalled` and shown as failed: Resume settles it first.
import { type MoveRun, RUNNING_STATES } from '../../../operations/storage-move/move-runs.js';
import { isAbandoned } from '../../operations/recover.js';
import type { OperationRow } from '../../operations/table.js';
import type { MoveView } from './move-schemas.js';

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

export function moveViewOf(run: MoveRun, operation: OperationRow | null): MoveView {
  const stalled = isStalled(run, operation);
  const state = stateOf(run, operation, stalled);
  const stoppable = state === 'running' && operation?.operation.cancellable === true;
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
    operation: run.lastOperation,
    stalled,
    can: { stop: stoppable, resume: state === 'stopped' || state === 'failed', cancel: false },
    serving: run.committedAt ? 'to' : 'from',
    ...(run.error ? { error: run.error } : {}),
    ...(run.warnings.length > 0 ? { warnings: run.warnings } : {}),
  };
}
