// `operations.wait`: reads the row until it is far enough, or the time is up.
// It starts nothing and stops nothing: at the time limit it answers the row as it is.
import { refusal } from '../errors.js';
import type { Operation } from './schemas.js';
import { shownOperation } from './shown.js';
import type { OperationTable } from './table.js';

const POLL_MS = 100;

/**
 * Far enough: past the commit (or finished, for kinds without one), and for `delivery` also past
 * the cache refresh: done, or pending with a reason, which says nobody waits for it any more.
 */
export function reached(operation: Operation, until: 'commit' | 'delivery'): boolean {
  if (operation.state === 'queued' || operation.state === 'running') return false;
  return until === 'commit' || operation.delivery?.state !== 'pending' || operation.delivery.reason !== undefined;
}

export async function waitFor(
  table: OperationTable,
  { site, id, until, timeoutMs }: { site: string; id: string; until: 'commit' | 'delivery'; timeoutMs: number },
): Promise<Operation> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = table.get(site, id);
    if (!row) throw refusal('OPERATION_UNKNOWN', 'not_found', 'This site has no such operation.');
    if (reached(row.operation, until) || Date.now() >= deadline) return shownOperation(row);
    await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, Math.max(0, deadline - Date.now()))));
  }
}
