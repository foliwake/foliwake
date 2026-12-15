// The writer fence of a checkpoint, on both operation layers: the publisher's durable states (sites.status,
// src/publish/db-rows.ts) and core's executor (operations.list), plus outstanding delivery work. Only terminal
// states pass; any state this list does not know is refused too.

/** Publisher states that end an operation (contract §3.5); `committed` and `invalidation_pending` do not. */
const PUBLISHER_TERMINAL = new Set(['done', 'failed', 'conflict', 'superseded', 'noop']);
/** Core operation states that end an operation; `unknown` waits for recovery, so it does not. */
const CORE_TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

/** Why writers are not fenced (empty: fenced). `status`: sites.status; `core`: operations.list's operations. */
export function fenceProblems(status, core) {
  const problems = [];
  for (const operation of status.operations ?? []) {
    if (!PUBLISHER_TERMINAL.has(operation.state)) {
      problems.push(`publisher operation ${operation.operation_id} is ${operation.state}`);
    }
  }
  for (const operation of core) {
    if (!CORE_TERMINAL.has(operation.state)) problems.push(`operation ${operation.id} is ${operation.state}`);
    if (operation.delivery?.state === 'pending') problems.push(`operation ${operation.id} has delivery pending`);
  }
  if (status.pendingInvalidations > 0) problems.push(`${status.pendingInvalidations} invalidation(s) pending`);
  return problems;
}
