// What an operation of the catalog journal could know by its delivery (docs/contracts/media-catalog.md §3.4): the
// history oracle holds each committed answer to it. Three ways lead to a record: a root the operation wrote, a root it
// read with the entries its replay needed, and a root it read that is the very one it had decided to write.
//
// The third leaves no write in the log when the deadline came between the decision and the send. The answer is no
// guess: the operation had read the root before, its process held the state at that root's tip, the operation had the
// bytes of the next entry in hand (it created them, or read them to adopt them), and the root it then read names that
// entry by digest. Another writer had adopted the candidate and committed it. So nothing is left to read: it is a
// catch-up of one entry that is already here. Without any one of the four, the answer is not allowed.
import { digestBytes } from '@foliwake/versioned-repository/canonical';

import {
  bytesSeen,
  keyOf,
  knowableFrom,
  recordOfReads,
  rootsRead,
  rootsWritten,
  seenOutcome,
} from './oracle-history.js';

const sameTip = (a, b) => a.epoch === b.epoch && a.tip.seq === b.tip.seq && a.tip.entry === b.tip.entry;

/** Whether `next` is the root that commits one entry over `base`. */
const follows = (base, next) =>
  base.epoch === next.epoch && base.tip.seq + 1 === next.tip.seq && base.generation + 1 === next.generation;

/** The operations of the same process delivered before `op` (from `oracle.history`, when the run gives one). */
function operationsBefore(oracle, op) {
  const same = (other) => other.process !== undefined && other.process === op.process;
  return (oracle.history ?? []).filter((other) => same(other) && other.deliveredAt < op.deliveredAt);
}

/** Whether `op` brought its process to the tip of `root` itself: by its writes, its reads, or a root it proposed. */
function reachedTip(oracle, op, root) {
  if (rootsWritten(oracle, op).some((written) => sameTip(written, root))) return true;
  const reads = rootsRead(oracle, op.invocation, op.deliveredAt).filter((read) => sameTip(read.root, root));
  if (reads.some((read) => knowableFrom(oracle, op, read, root.tip.seq))) return true;
  return reads.some((read) => isProposed(oracle, op, read));
}

/** Whether the process of `op` could hold the state at the tip of `root` by the delivery of `op`. */
const holdsTip = (oracle, op, root) =>
  [op, ...operationsBefore(oracle, op)].some((one) => reachedTip(oracle, one, root));

/** Whether `call` put the entry `root` names in the hands of its caller: created with its bytes, or read. */
function givesTipEntry(call, root, deliveredAt) {
  if (call.key !== keyOf(root.epoch, root.tip.seq)) return false;
  const isCreated = call.op === 'putCreateOnly' && seenOutcome(call, deliveredAt) === 'created';
  const bytes = isCreated ? call.bytes : bytesSeen(call, deliveredAt);
  return Boolean(bytes) && digestBytes(bytes) === root.tip.entry;
}

/**
 * Whether the root of `read` is one `op` had decided to write before it read it: it had read the root before that
 * one, held the state there, and then had the entry that this root commits.
 */
function isProposed(oracle, op, read) {
  const before = read.call.invokedAt;
  const inHand = oracle.seenBy(op.invocation, before).filter((call) => givesTipEntry(call, read.root, before));
  return inHand.some((candidate) => {
    const earlier = { ...op, deliveredAt: candidate.invokedAt };
    const bases = rootsRead(oracle, op.invocation, earlier.deliveredAt).filter(({ root }) => follows(root, read.root));
    return bases.some(({ root }) => holdsTip(oracle, earlier, root));
  });
}

/**
 * The first record of `id` the operation could know by its delivery: at a root it wrote or read back, at one it read
 * with the entries its replay needs delivered after, or at one it had proposed and then read.
 */
export function knowableRecord(oracle, outcome, id = outcome.request.id) {
  for (const root of rootsWritten(oracle, outcome)) {
    const record = oracle.held(root) ? oracle.stateOf(root).requests[id] : undefined;
    if (record !== undefined) return record;
  }
  const byProposal = (_oracle, op, read) => isProposed(oracle, op, read);
  return recordOfReads(oracle, outcome, id, knowableFrom) ?? recordOfReads(oracle, outcome, id, byProposal);
}
