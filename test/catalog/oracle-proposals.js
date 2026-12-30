// What an operation of the catalog journal established, and what it could know, by its delivery
// (docs/contracts/media-catalog.md §3.4): the history oracle holds each committed answer to it. Three ways lead to a
// record: a root the operation wrote, a root it read with the entries its replay needed, and a root it read that is
// the very one it had decided to write.
//
// The third leaves no write in the log when the deadline came between the decision and the send. The answer is no
// guess: the operation had read the root before, its process held the state at that root's tip, the operation had the
// bytes of the next entry in hand (it created them, or read them to adopt them), and the root it then read names that
// entry by digest. Another writer had adopted the candidate and committed it. So nothing is left to read: it is a
// catch-up of one entry that is already here. Without any one of the four, the answer is not allowed.
//
// The state its process held is followed step by step from what it replayed whole or founded (`tipsHeld`): a catch-up
// counts only from the entry the process already held, so an entry it skipped breaks everything after it.
import { digestBytes } from '@foliwake/versioned-repository/canonical';

import {
  authenticatedFrom,
  bytesSeen,
  holdsRange,
  keyOf,
  keysSeen,
  knowableFrom,
  lowestAsked,
  recordOfReads,
  rootsRead,
  rootsWritten,
  seenOutcome,
  workOn,
} from './oracle-history.js';

/** Whether `next` is the root that commits one entry over `base`. */
const follows = (base, next) =>
  base.epoch === next.epoch && base.tip.seq + 1 === next.tip.seq && base.generation + 1 === next.generation;

/** Whether `call` put the entry `root` names in the hands of its caller: created with its bytes, or read. */
function givesTipEntry(call, root, deliveredAt) {
  if (call.key !== keyOf(root.epoch, root.tip.seq)) return false;
  const isCreated = call.op === 'putCreateOnly' && seenOutcome(call, deliveredAt) === 'created';
  const bytes = isCreated ? call.bytes : bytesSeen(call, deliveredAt);
  return Boolean(bytes) && digestBytes(bytes) === root.tip.entry;
}

/**
 * The call that gave `op` the candidate `root` commits, before `before`, in the round of the root before that one: what
 * makes `root` the one the operation decides to write. Undefined when there is none.
 */
function candidateFor(oracle, op, root, before) {
  const bases = rootsRead(oracle, op.invocation, before).filter((read) => follows(read.root, root));
  const rounds = bases.flatMap((base) => workOn(oracle, op.invocation, base.call, before));
  return rounds.find((call) => givesTipEntry(call, root, before));
}

/** The step a root read made possible: a whole replay (`from` null), a catch-up from the entry before it, or none. */
function stepOfRead(oracle, op, read) {
  const { root, call } = read;
  const step = { epoch: root.epoch, to: root.tip.seq };
  const sent = workOn(oracle, op.invocation, call, op.deliveredAt).filter(({ op: kind }) => kind === 'get');
  const lowest = lowestAsked(sent, root);
  if (lowest <= root.opening.seq) return knowableFrom(oracle, op, read, root.tip.seq) ? [{ ...step, from: null }] : [];
  const isWhole =
    lowest <= root.tip.seq && holdsRange(keysSeen(sent, op.deliveredAt), root.epoch, lowest, root.tip.seq);
  return isWhole ? [{ ...step, from: lowest - 1 }] : [];
}

/** The step of committing one entry: `root`, known at `at` to be committed, over the one the operation decided on. */
function stepOfCommit(oracle, op, root, at) {
  const step = { epoch: root.epoch, to: root.tip.seq };
  if (root.tip.seq === root.opening.seq) return [{ ...step, from: null }];
  return candidateFor(oracle, op, root, at) === undefined ? [] : [{ ...step, from: root.tip.seq - 1 }];
}

/** Every step `op` could take its process's state by, up to its delivery. */
function stepsOf(oracle, op) {
  const reads = rootsRead(oracle, op.invocation, op.deliveredAt);
  const byRead = reads.flatMap((read) => stepOfRead(oracle, op, read));
  const byReadBack = reads.flatMap((read) => {
    const isFounding = read.root.tip.seq === read.root.opening.seq;
    return isFounding ? [] : stepOfCommit(oracle, op, read.root, read.call.invokedAt);
  });
  const byWrite = rootsWritten(oracle, op).flatMap((root) => stepOfCommit(oracle, op, root, op.deliveredAt));
  return [...byRead, ...byReadBack, ...byWrite];
}

/** The operations of the same process delivered before `op` (from `oracle.history`, when the run gives one). */
function operationsBefore(oracle, op) {
  const same = (other) => other.process !== undefined && other.process === op.process;
  return (oracle.history ?? []).filter((other) => same(other) && other.deliveredAt < op.deliveredAt);
}

const tipName = (epoch, seq) => `${epoch}/${seq}`;

/**
 * The tips whose state the process of `op` could hold by the delivery of `op`: each step starts from one it held. The
 * tip of a journal only moves up, and so does the state of a process: the steps in order of their tips are in order.
 */
function tipsHeld(oracle, op) {
  const held = new Set();
  const steps = [...operationsBefore(oracle, op), op].flatMap((one) => stepsOf(oracle, one));
  for (const { epoch, from, to } of steps.sort((a, b) => a.to - b.to)) {
    if (from === null || held.has(tipName(epoch, from))) held.add(tipName(epoch, to));
  }
  return held;
}

/** Whether the root of `read` is one `op` had decided to write before it read it, on a state its process held. */
function isProposed(oracle, op, read) {
  const { root, call } = read;
  const candidate = candidateFor(oracle, op, root, call.invokedAt);
  if (candidate === undefined) return false;
  return tipsHeld(oracle, { ...op, deliveredAt: candidate.invokedAt }).has(tipName(root.epoch, root.tip.seq - 1));
}

/** The first record of `id` at a root the operation wrote or read back, or by one of `ways` at a root it read. */
function recordBy(oracle, outcome, id, ways) {
  for (const root of rootsWritten(oracle, outcome)) {
    const record = oracle.held(root) ? oracle.stateOf(root).requests[id] : undefined;
    if (record !== undefined) return record;
  }
  return recordOfReads(oracle, outcome, id, (...read) => ways.some((way) => way(...read)));
}

/**
 * The first record of request id `id` (the outcome's own by default) that the invocation's own observations
 * established, if they did: committing its own request, or another one whose replay applied that record.
 */
export const establishedRecord = (oracle, outcome, id = outcome.request.id) =>
  recordBy(oracle, outcome, id, [authenticatedFrom, isProposed]);

/** The first record of `id` the operation could know by its delivery, whatever its deadlines. */
export const knowableRecord = (oracle, outcome, id = outcome.request.id) =>
  recordBy(oracle, outcome, id, [knowableFrom, isProposed]);
