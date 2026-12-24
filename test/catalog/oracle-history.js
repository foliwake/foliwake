// The history the oracle of the catalog journal reconstructs from the log of a fault store (fault-store.js): every
// root the store held and when, every entry created, and for each invocation what it sent and what it was answered up
// to the moment its own answer was delivered, in order. A call sent before delivery may still apply (it counts for
// `submitted: false`); only an answer the invocation had before delivery, and before it abandoned the call, counts for
// what it knew. From that it says which first record an invocation established and which of its own writes it had
// not seen settled. oracle.js holds the assertions.
import { digestBytes } from '@foliwake/versioned-repository/canonical';

import { replay } from './reference-replay.js';
import { EPOCH_KEY, readStore } from './reference-store.js';

export const ENTRY_KEY = /catalog\/v1\/journal\/(ep_[0-9a-hjkmnp-tv-z]{20})\/(\d{12})\.json$/;
export const GENESIS_KEY = 'catalog/v1/genesis.json';
export const parse = (bytes) => JSON.parse(Buffer.from(bytes).toString('utf8'));
export const keyOf = (epoch, seq) => `catalog/v1/journal/${epoch}/${String(seq).padStart(12, '0')}.json`;

/** The roots the store held, in the order they were applied: `{at, root}`. */
function rootHistory(log) {
  const writes = log.filter((call) => call.key === EPOCH_KEY && call.op !== 'get' && call.appliedAt !== null);
  return writes
    .sort((a, b) => a.appliedAt - b.appliedAt)
    .map((call) => ({ at: call.appliedAt, root: parse(call.bytes) }));
}

/** Every entry ever created, by key, with when it was applied. */
function entriesOf(log) {
  const entries = new Map();
  for (const call of log) {
    if (call.op !== 'putCreateOnly' || call.appliedAt === null || !ENTRY_KEY.test(call.key)) continue;
    entries.set(call.key, { at: call.appliedAt, record: parse(call.bytes) });
  }
  return entries;
}

/** The summary of a root a read or a status names: its epoch, tip and generation. */
export const summaryOf = (root) => ({ epoch: root.epoch, tip: { ...root.tip }, generation: root.generation });

/** Whether an entry carries `request`: its id and its payload. */
export const carriesRequest = (entry, request) =>
  entry.request.id === request.id && entry.request.payload === request.payload;

export class Oracle {
  constructor(store, scope) {
    this.store = store;
    this.scope = scope;
    this.roots = rootHistory(store.log);
    this.entries = entriesOf(store.log);
    this.genesis = store.log.find((call) => call.key.endsWith('genesis.json') && call.appliedAt !== null);
  }

  /** The root the store held at `at`; null before the first. */
  rootAt(at) {
    let found = null;
    for (const { at: when, root } of this.roots) if (when <= at) found = root;
    return found;
  }

  /** Whether `root` is one the store held (a root write applied it). */
  held(root) {
    return this.roots.some(
      ({ root: held }) => held.generation === root.generation && held.tip.entry === root.tip.entry,
    );
  }

  /** The state the chain of `root` replays to, by the reference readers. */
  stateOf(root) {
    if (root === null) return replay(this.scope, []);
    const map = new Map([...this.entries].map(([key, { record }]) => [key, record]));
    map.set(EPOCH_KEY, root);
    map.set(GENESIS_KEY, parse(this.genesis.bytes));
    return replay(this.scope, readStore(map, this.scope).entries);
  }

  /** The first record of `id` at the latest root. */
  finalRecord(id) {
    return this.stateOf(this.roots.at(-1)?.root ?? null).requests[id];
  }

  /** The calls of one invocation sent before `deliveredAt`: what it may have done (a write sent may still land). */
  callsOf(invocation, deliveredAt = Infinity) {
    return this.store.log.filter((call) => call.invocation === invocation && call.invokedAt < deliveredAt);
  }

  /** The calls of one invocation whose answers it had before `deliveredAt`: what it knew. */
  seenBy(invocation, deliveredAt = Infinity) {
    return this.callsOf(invocation, deliveredAt).filter((call) => seen(call, deliveredAt));
  }
}

/**
 * Whether the caller had the answer of `call` before `deliveredAt`: it came back before then, and before the caller
 * gave the call up (an abandoned call's later answer reaches no one).
 */
export function seen(call, deliveredAt = Infinity) {
  if (call.answeredAt === undefined || !(call.answeredAt < deliveredAt)) return false;
  return call.abandonedAt === undefined || call.answeredAt < call.abandonedAt;
}

/** The outcome of `call` as its caller knew it by `deliveredAt`: null while it had no answer (unknown). */
export const seenOutcome = (call, deliveredAt) => (seen(call, deliveredAt) ? call.outcome : null);

/** The candidate a logged write would install or commit: the entry itself, or the entry a root write names. */
export function candidateOf(oracle, call) {
  if (call.op === 'putCreateOnly' && ENTRY_KEY.test(call.key)) {
    return { key: call.key, digest: digestBytes(call.bytes), entry: parse(call.bytes) };
  }
  if (call.op !== 'putIfMatch' || call.key !== EPOCH_KEY) return null;
  const root = parse(call.bytes);
  const key = keyOf(root.epoch, root.tip.seq);
  const entry = oracle.entries.get(key)?.record;
  return entry === undefined ? null : { key, digest: root.tip.entry, entry };
}

/** The roots an invocation was answered by reads, with their bytes, in order: the root, and the call that read it. */
export function rootsRead(oracle, invocation, deliveredAt) {
  return oracle
    .seenBy(invocation, deliveredAt)
    .filter((call) => call.op === 'get' && call.key === EPOCH_KEY && call.returned)
    .map((call) => ({ call, root: parse(call.returned) }));
}

/** The calls of an invocation after `from` and before its next root read (the work done on that root). */
function workOn(oracle, invocation, from, deliveredAt) {
  const calls = oracle.callsOf(invocation, deliveredAt).filter((call) => call.invokedAt > from.invokedAt);
  const next = calls.findIndex((call) => call.op === 'get' && call.key === EPOCH_KEY);
  return next < 0 ? calls : calls.slice(0, next);
}

/**
 * Whether the work on a root authenticated its entries from `seq` to the tip: every one read and answered to the
 * invocation, no read of that work answered as failed (a failed read stops a walk or a catch-up before anything of it
 * is applied), and every answered read ended before the deadline of that work (a read the engine did not send at its
 * deadline leaves no call in the log). Work begun before the ordinary deadline ends at it; the reconciliation's ends
 * at the absolute one.
 */
function authenticatedFrom(oracle, outcome, read, seq) {
  const { ordinaryAtMs = Infinity, absoluteAtMs = Infinity, deliveredAt } = outcome;
  const cutoff = read.call.doneAtMs < ordinaryAtMs ? ordinaryAtMs : absoluteAtMs;
  const sent = workOn(oracle, outcome.invocation, read.call, deliveredAt).filter((call) => call.op === 'get');
  const work = sent.filter((call) => seen(call, deliveredAt));
  if (work.some((call) => call.outcome !== 'ok' && call.outcome !== 'missing')) return false;
  if (work.some((call) => !(call.doneAtMs < cutoff))) return false;
  const keys = new Set(work.filter((call) => call.returned).map((call) => call.key));
  for (let at = seq; at <= read.root.tip.seq; at += 1) if (!keys.has(keyOf(read.root.epoch, at))) return false;
  return true;
}

/**
 * The roots an invocation committed or saw committed: its root writes answered ok to it, or sent and then read back
 * by a read answered to it.
 */
function rootsWritten(oracle, outcome) {
  const { invocation, deliveredAt } = outcome;
  const rootWrite = (call) => call.op === 'putIfMatch' && call.key === EPOCH_KEY;
  const writes = oracle.callsOf(invocation, deliveredAt).filter(rootWrite);
  const reads = oracle.seenBy(invocation, deliveredAt).filter((call) => call.op === 'get' && call.returned);
  const readBack = (write) => reads.some((call) => Buffer.from(call.returned).equals(write.bytes));
  const committed = (write) => seenOutcome(write, deliveredAt) === 'ok' || readBack(write);
  return writes.filter(committed).map((write) => parse(write.bytes));
}

/**
 * The first record of request id `id` (the outcome's own by default) that the invocation's own observations
 * established, if they did: committing its own request, or another one whose replay applied that record.
 */
export function establishedRecord(oracle, outcome, id = outcome.request.id) {
  for (const root of rootsWritten(oracle, outcome)) {
    const record = oracle.held(root) ? oracle.stateOf(root).requests[id] : undefined;
    if (record !== undefined) return record;
  }
  for (const read of rootsRead(oracle, outcome.invocation, outcome.deliveredAt)) {
    if (!oracle.held(read.root)) continue;
    const record = oracle.stateOf(read.root).requests[id];
    if (record !== undefined && authenticatedFrom(oracle, outcome, read, record.seq)) return record;
  }
  return undefined;
}

/** Writes of an invocation that may have installed a candidate, or committed one, and have not been seen to fail. */
const UNSETTLED = new Set(['created', 'ambiguous', 'unsupported', null]);

/** Whether the invocation later read the key of `attempt` and found other bytes there (create-only: one object). */
function disproved(oracle, attempt, call, deliveredAt) {
  const later = oracle.seenBy(call.invocation, deliveredAt).filter((next) => next.invokedAt > call.invokedAt);
  return later.some(
    (next) =>
      next.op === 'get' && next.key === attempt.key && next.returned && digestBytes(next.returned) !== attempt.digest,
  );
}

/** The writes of the invocation carrying its request that nothing the invocation observed has settled. */
export function unresolvedAttempts(oracle, outcome) {
  const open = [];
  for (const call of oracle.callsOf(outcome.invocation, outcome.deliveredAt)) {
    if (call.op === 'get' || !UNSETTLED.has(seenOutcome(call, outcome.deliveredAt))) continue;
    const attempt = candidateOf(oracle, call);
    if (attempt === null || !carriesRequest(attempt.entry, outcome.request)) continue;
    if (!disproved(oracle, attempt, call, outcome.deliveredAt)) open.push(call);
  }
  return open;
}
