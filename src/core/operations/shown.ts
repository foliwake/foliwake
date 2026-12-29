// An operation as a client reads it: the row, and a hint that its claim ran out. The hint is this reader's clock
// against the worker's last renewal, so a paused worker or another clock can cause it. Whether the row may be
// taken is decided by recovery alone, under the site's locks (claims.ts).
import { FINISHED_STATES, type Operation } from './schemas.js';
import type { OperationRow } from './table.js';

const claimRanOut = (row: OperationRow, nowMs: number): boolean =>
  !FINISHED_STATES.has(row.operation.state) && row.leaseUntil < nowMs;

export function shownOperation(row: OperationRow, nowMs: number = Date.now()): Operation {
  return claimRanOut(row, nowMs) ? { ...row.operation, abandoned: true } : row.operation;
}
