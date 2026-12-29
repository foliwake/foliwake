// An operation as a client reads it: the row, and whether its worker is gone. The lease alone says so. A
// living worker renews it, so a row past its lease is one `operations.recover` may take; recovery itself
// judges the row again before it does.
import { FINISHED_STATES, type Operation } from './schemas.js';
import type { OperationRow } from './table.js';

const isAbandonedNow = (row: OperationRow, nowMs: number): boolean =>
  !FINISHED_STATES.has(row.operation.state) && row.leaseUntil < nowMs;

export function shownOperation(row: OperationRow, nowMs: number = Date.now()): Operation {
  return isAbandonedNow(row, nowMs) ? { ...row.operation, abandoned: true } : row.operation;
}
