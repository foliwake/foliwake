// What an operation of the catalog journal established, and what it could know, by its delivery
// (docs/contracts/media-catalog.md §3.4): the history oracle holds each committed answer to it. Three ways lead to a
// record: a root the operation wrote, a root it read with the entries its replay needed, and a root it read that is
// the very one it had decided to write.
//
// The third leaves no write in the log when the deadline came between the decision and the send. The answer is no
// guess: the operation had read the root before, its process held the state at that root's tip, the operation had the
// bytes of the next entry in hand (it created them, or read them to adopt them), and the root it then read names that
// entry by digest. Another writer had adopted the candidate and committed it. So nothing is left to read: it is a
// catch-up of one entry that is already here. Without any one of the four, or without the look at the clock that kept
// the write from being sent, the answer is not allowed.
//
// The state its process held is followed step by step from what it replayed whole or founded (`tipsHeld`): a catch-up
// counts only from the entry the process already held, so an entry it skipped breaks everything after it.
import assert from 'node:assert/strict';

import { digestBytes } from '@foliwake/versioned-repository/canonical';

import {
  ENTRY_KEY,
  GENESIS_KEY,
  authenticatedFrom,
  bytesSeen,
  holdsRange,
  keyOf,
  keysSeen,
  knowableFrom,
  looksAfter,
  lowestAsked,
  phaseOf,
  recordOfReads,
  rootsRead,
  rootWrites,
  sawDeadlinePass,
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

/**
 * The engine looks at its clock twice before it sends a write: as it begins the write, and as it sends it. With both in
 * time the write is sent, and is in the log.
 */
const LOOKS_BEFORE_A_WRITE = 2;

/**
 * Whether the deadline kept `op` from sending the root write it had decided on with `candidate`: one of the looks it
 * took for that write, with the candidate in hand and before it sent anything else, found the time of its work over.
 */
function wasKeptFromSending(oracle, op, candidate) {
  const work = phaseOf(oracle, candidate);
  const next = oracle.callsOf(op.invocation).find((call) => call.invokedAt > candidate.answeredAt);
  const looks = looksAfter(oracle, { ...op, deliveredAt: next?.invokedAt }, candidate.answeredAt);
  const forWrite = looks.slice(0, LOOKS_BEFORE_A_WRITE);
  return work !== undefined && forWrite.some((look) => look.ms >= work.endsAtMs);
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

/** Whether `op` had what founding `root` takes before `before`: the opening's bytes, and genesis, created or read. */
function hadOpening(oracle, op, root, before) {
  const had = oracle.seenBy(op.invocation, before);
  const isGenesis = (call) => call.key === GENESIS_KEY && ['created', 'ok'].includes(call.outcome);
  return had.some(isGenesis) && had.some((call) => givesTipEntry(call, root, before));
}

/** The step of committing one entry: `root`, decided on before `at`, over the root before it, or the founding one. */
function stepOfCommit(oracle, op, root, at) {
  const step = { epoch: root.epoch, to: root.tip.seq };
  if (root.tip.seq === root.opening.seq) return hadOpening(oracle, op, root, at) ? [{ ...step, from: null }] : [];
  return candidateFor(oracle, op, root, at) === undefined ? [] : [{ ...step, from: root.tip.seq - 1 }];
}

/** The candidate of the root of `read`, when `op` had decided to write that root and its deadline kept it from it. */
function unsentCandidate(oracle, op, { root, call }) {
  const candidate = candidateFor(oracle, op, root, call.invokedAt);
  if (candidate === undefined) return undefined;
  return wasKeptFromSending(oracle, op, candidate) ? candidate : undefined;
}

/** Every step `op` could take its process's state by, up to its delivery. */
function stepsOf(oracle, op) {
  const reads = rootsRead(oracle, op.invocation, op.deliveredAt);
  const byRead = reads.flatMap((read) => stepOfRead(oracle, op, read));
  const proposed = reads.filter((read) => unsentCandidate(oracle, op, read) !== undefined);
  const byProposal = proposed.map(({ root }) => ({ epoch: root.epoch, to: root.tip.seq, from: root.tip.seq - 1 }));
  const byWrite = rootWrites(oracle, op).flatMap(({ call, root }) => stepOfCommit(oracle, op, root, call.invokedAt));
  return [...byRead, ...byProposal, ...byWrite];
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
  const { root } = read;
  const candidate = unsentCandidate(oracle, op, read);
  if (candidate === undefined) return false;
  return tipsHeld(oracle, { ...op, deliveredAt: candidate.invokedAt }).has(tipName(root.epoch, root.tip.seq - 1));
}

/**
 * The last time `op` asked for what a replay to the root of `read` needs: a replay with a failed read is sent again
 * whole, from the entry it began with, and only the last one can have been applied.
 */
function lastReplay(oracle, op, { root, call }) {
  const isPart = ({ key }) => key === GENESIS_KEY || (ENTRY_KEY.test(key) && key <= keyOf(root.epoch, root.tip.seq));
  const reads = workOn(oracle, op.invocation, call, op.deliveredAt).filter((one) => one.op === 'get' && isPart(one));
  return reads.slice(reads.findLastIndex((one) => one.key === reads[0].key));
}

/**
 * What a root read did to the state of its process: `held` by a whole replay that was applied, `lost` by a catch-up
 * that was stopped as it was applied, or nothing.
 */
function effectOfRead(oracle, op, read) {
  const { root } = read;
  const reads = lastReplay(oracle, op, read);
  const lowest = lowestAsked(reads, root);
  const keys = keysSeen(reads, op.deliveredAt);
  const isDelivered = reads.every((one) => keys.has(one.key)) && holdsRange(keys, root.epoch, lowest, root.tip.seq);
  if (lowest > root.tip.seq || !isDelivered) return null;
  const isStopped = wasStoppedApplying(oracle, op, read, reads, root.tip.seq - lowest + 1);
  if (lowest > root.opening.seq) return isStopped ? 'lost' : null;
  return !isStopped && knowableFrom(oracle, op, read, root.tip.seq) ? 'held' : null;
}

/**
 * Whether a replay of `count` entries by `reads`, all delivered, was stopped by its deadline as it applied them; a
 * catch-up stopped so drops the state (contract §5). For a commit a look at the clock shows it. A read or a status
 * reports no work: there it is the one thing left that makes the store unavailable, when nothing was sent after.
 */
function wasStoppedApplying(oracle, op, { call }, reads, count) {
  const work = phaseOf(oracle, call);
  if (work !== undefined) return sawDeadlinePass(oracle, op, work, reads, count);
  const last = oracle.callsOf(op.invocation, op.deliveredAt).at(-1);
  return op.error?.code === 'STORE_UNAVAILABLE' && last === reads.at(-1);
}

/** Whether the process of `op` had lost its state by the delivery of `op`, and not replayed the journal since. */
export function hasLostState(oracle, op) {
  const inOrder = operationsBefore(oracle, op).sort((a, b) => a.deliveredAt - b.deliveredAt);
  const effects = [...inOrder, op].flatMap((one) =>
    rootsRead(oracle, one.invocation, one.deliveredAt).map((read) => effectOfRead(oracle, one, read)),
  );
  return effects.filter((effect) => effect !== null).at(-1) === 'lost';
}

/**
 * Whether the entries `op` asked for after `read` are a catch-up from a state its process held, when they do not reach
 * down to the opening. They are not in readiness, which only a process without a state goes through, nor when the
 * process could not hold the entry before them, or had lost its state: that is a whole replay that stopped before it
 * asked for its first entries. An operation without a process says nothing of its state, and is taken by its word.
 */
function startsFromHeld(oracle, op, { root, call }) {
  const sent = workOn(oracle, op.invocation, call, op.deliveredAt).filter(({ op: kind }) => kind === 'get');
  const lowest = lowestAsked(sent, root);
  if (lowest <= root.opening.seq || lowest > root.tip.seq) return true;
  if (phaseOf(oracle, call)?.name === 'readiness') return false;
  if (op.process === undefined) return true;
  const before = { ...op, deliveredAt: call.invokedAt };
  if (hasLostState(oracle, before)) return false;
  return tipsHeld(oracle, before).has(tipName(root.epoch, lowest - 1));
}

/**
 * Whether the entries asked for after `read`, not from a state the process held, are a whole replay that stopped: it
 * asks from the tip downwards, and something stopped it, a read without an answer or a look past its deadline.
 */
function isStoppedReplay(oracle, op, { root, call }) {
  const work = workOn(oracle, op.invocation, call, op.deliveredAt);
  const entries = work.filter((one) => one.op === 'get' && ENTRY_KEY.test(one.key));
  if (entries[0]?.key !== keyOf(root.epoch, root.tip.seq)) return false;
  if (entries.some((one) => !bytesSeen(one, op.deliveredAt))) return true;
  const { endsAtMs = Infinity } = phaseOf(oracle, call) ?? {};
  const next = oracle.callsOf(op.invocation).find((one) => one.invokedAt > work.at(-1).invokedAt);
  const looks = looksAfter(oracle, { ...op, deliveredAt: next?.invokedAt ?? op.deliveredAt }, call.answeredAt);
  return looks.some((look) => look.ms >= endsAtMs);
}

/** Every catch-up starts from a state the process held: one from an entry it never had is no work of an engine. */
export function checkCatchUps(oracle, outcome) {
  for (const read of rootsRead(oracle, outcome.invocation, outcome.deliveredAt)) {
    if (startsFromHeld(oracle, outcome, read) || isStoppedReplay(oracle, outcome, read)) continue;
    assert.fail(`${outcome.invocation}: it caught up to ${read.root.tip.seq} from an entry its process never held`);
  }
}

/** The way `way` by the entries read after a root, for a replay that is whole or starts from a state it held. */
const fromHeld = (way) => (oracle, op, read, seq) => way(oracle, op, read, seq) && startsFromHeld(oracle, op, read);

/** The first record of `id` at a root the operation wrote or read back, or by one of `ways` at a root it read. */
function recordBy(oracle, outcome, id, ways) {
  for (const { root } of rootWrites(oracle, outcome)) {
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
  recordBy(oracle, outcome, id, [fromHeld(authenticatedFrom), isProposed]);

/** The first record of `id` the operation could know by its delivery, whatever its deadlines. */
export const knowableRecord = (oracle, outcome, id = outcome.request.id) =>
  recordBy(oracle, outcome, id, [fromHeld(knowableFrom), isProposed]);
