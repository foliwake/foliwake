// What a process of the catalog journal holds in memory (docs/contracts/media-catalog.md §5), as the history oracle
// reconstructs it from the operations of that process: its commits of any request, its reads and its statuses, both
// delivered and failed. One process runs one operation at a time (its queue), so the operations delivered before an
// outcome's delivery ran before it, unless the outcome expired in the queue behind one of them.
//
// Two readings. What the process must hold: records an earlier operation applied (a commit's authenticated chain, or
// the root a read or a status brought the state to). A later operation that made no store call answered from that
// memory: a state once applied can be dropped later, but then the next commit makes store calls; and a state applied
// again only grows. What the process may hold: records an earlier operation could know, a necessary condition for
// a committed answer that did not come from the operation's own observations.
import { establishedRecord, keyOf, rootsRead } from './oracle-history.js';
import { knowableRecord } from './oracle-proposals.js';

/** The answer a first record gives an outcome: its result and sequence, or the reuse of the id. */
export function answerOfRecord(record, request) {
  if (record.payload !== request.payload) return 'CATALOG_REQUEST_REUSED';
  const answer = record.result === 'applied' ? { result: 'applied' } : { result: 'void', reason: record.reason };
  return JSON.stringify({ ...answer, seq: record.seq });
}

/** What an earlier answer of the same id says: the record it named, or only that the record has another payload. */
function answeredBefore(other, outcome) {
  if (other.request?.id !== outcome.request.id) return undefined;
  if (other.answer) {
    const { result, reason, seq } = other.answer;
    return answerOfRecord({ result, reason, seq, payload: other.request.payload }, outcome.request);
  }
  const reused = other.error?.code === 'CATALOG_REQUEST_REUSED';
  return reused && other.request.payload === outcome.request.payload ? 'CATALOG_REQUEST_REUSED' : undefined;
}

/** Whether an operation is a read or a status (delivered or failed), not a commit. */
const isObserving = (op) => op.kind === 'read' || op.kind === 'status';

/** Whether a delivered read or status names a root (it brought the state to the last root it read). */
const namesRoot = (op) => (op.read !== undefined ? op.read.root !== null : op.status?.root !== undefined);

/**
 * The root a read or a status brought its process's state to: the last root it read, when it was delivered with a
 * root; for one that failed, a root after whose read it asked for the successor key (a status asks for it only once
 * the state is at that root's tip).
 */
export function syncedRoot(oracle, op) {
  const reads = rootsRead(oracle, op.invocation, op.deliveredAt);
  if (op.error === undefined) return namesRoot(op) ? (reads.at(-1)?.root ?? null) : null;
  const calls = oracle.callsOf(op.invocation, op.deliveredAt);
  for (const { call, root } of reads.reverse()) {
    const successor = keyOf(root.epoch, root.tip.seq + 1);
    if (calls.some((next) => next.invokedAt > call.invokedAt && next.key === successor)) return root;
  }
  return null;
}

/** The record of `id` at the root an observing operation synced its process to. */
function syncedRecord(oracle, op, id) {
  const root = syncedRoot(oracle, op);
  return root === null ? undefined : oracle.stateOf(root).requests[id];
}

/** What one earlier operation taught its process of the outcome's id; `may` reads what it could know. */
function learnedFrom(oracle, other, outcome, may) {
  const { id } = outcome.request;
  const answered = isObserving(other) ? undefined : answeredBefore(other, outcome);
  if (answered !== undefined) return answered;
  let record = isObserving(other) ? syncedRecord(oracle, other, id) : establishedRecord(oracle, other, id);
  if (record === undefined && may) record = knowableRecord(oracle, other, id);
  return record === undefined ? undefined : answerOfRecord(record, outcome.request);
}

/** The operations of the outcome's process delivered before it, in order: those that ran before it. */
function earlierOf(history, outcome) {
  const same = (other) => other !== outcome && other.process !== undefined && other.process === outcome.process;
  return history.filter((other) => same(other) && other.deliveredAt < outcome.deliveredAt);
}

/**
 * Whether the outcome may have expired in its process's queue: an operation ahead of it (started before it) still
 * held the queue when it was answered (delivered after it). An operation that ended before then gave it the queue.
 */
export function waitedInQueue(outcome, history) {
  if (outcome.startedAt === undefined) return false;
  const ahead = (other) => other.startedAt < outcome.startedAt && other.deliveredAt > outcome.deliveredAt;
  return history.some((other) => other !== outcome && other.process === outcome.process && ahead(other));
}

/** What the outcome's process held authenticated when the outcome took the queue (`may`: could have held). */
export function processAnswer(oracle, history, outcome, may = false) {
  for (const other of earlierOf(history, outcome)) {
    const known = learnedFrom(oracle, other, outcome, may);
    if (known !== undefined) return known;
  }
  return undefined;
}
