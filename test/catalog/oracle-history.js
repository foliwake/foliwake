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
    this.phases = store.phases ?? [];
    this.looks = store.looks ?? [];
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

/**
 * The bytes a get delivered to its caller by `deliveredAt`: only a successful get's. A get that failed after the
 * store retrieved its bytes (a lost reply) delivered none.
 */
export const bytesSeen = (call, deliveredAt) =>
  call.op === 'get' && call.outcome === 'ok' && seen(call, deliveredAt) ? call.returned : null;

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
    .filter((call) => call.key === EPOCH_KEY && bytesSeen(call, deliveredAt))
    .map((call) => ({ call, root: parse(call.returned) }));
}

/** The calls of an invocation after `from` and before its next root read (the work done on that root). */
export function workOn(oracle, invocation, from, deliveredAt) {
  const calls = oracle.callsOf(invocation, deliveredAt).filter((call) => call.invokedAt > from.invokedAt);
  const next = calls.findIndex((call) => call.op === 'get' && call.key === EPOCH_KEY);
  return next < 0 ? calls : calls.slice(0, next);
}

/** The keys whose bytes the gets of `calls` delivered by `deliveredAt`. */
export const keysSeen = (calls, deliveredAt) =>
  new Set(calls.filter((call) => bytesSeen(call, deliveredAt)).map((call) => call.key));

/** Whether `keys` holds every entry of `epoch` from `first` through `last`. */
export function holdsRange(keys, epoch, first, last) {
  for (let at = first; at <= last; at += 1) if (!keys.has(keyOf(epoch, at))) return false;
  return true;
}

/** The lowest sequence of the root's epoch whose entry the work asked for; Infinity when it asked for none. */
export function lowestAsked(sent, root) {
  const seqs = sent.map((call) => ENTRY_KEY.exec(call.key)).filter((m) => m !== null && m[1] === root.epoch);
  return Math.min(...seqs.map((m) => Number(m[2])));
}

/** The invocations of the outcome's process that ran before it (from `oracle.history`, when the run gives one). */
function invocationsBefore(oracle, outcome) {
  const same = (op) => op !== outcome && op.process !== undefined && op.process === outcome.process;
  const earlier = (oracle.history ?? []).filter((op) => same(op) && op.deliveredAt < outcome.deliveredAt);
  return new Set([outcome.invocation, ...earlier.map((op) => op.invocation)]);
}

/** Whether a call read genesis for its process. */
const readsGenesis = (call) => seen(call) && call.op === 'get' && call.key === GENESIS_KEY && call.outcome === 'ok';

/** Whether an invocation founded the journal before `before`: its founding root was created, or read back. */
const hasFounded = (oracle, invocation, before) =>
  rootWrites(oracle, { invocation, deliveredAt: before }).some(({ call }) => call.op === 'putCreateOnly');

/**
 * Whether the outcome's process had checked genesis before `call`: by its own earlier calls, or those of the
 * operations of its process that ran before it. Without such evidence a cold walk that asked for no genesis cannot
 * have authenticated its chain.
 */
function genesisCheckedBefore(oracle, outcome, call) {
  const names = invocationsBefore(oracle, outcome);
  const before = (earlier) => names.has(earlier.invocation) && earlier.answeredAt < call.invokedAt;
  if (oracle.store.log.some((earlier) => before(earlier) && readsGenesis(earlier))) return true;
  return [...names].some((invocation) => hasFounded(oracle, invocation, call.invokedAt));
}

/**
 * Whether the work authenticated the chain the replay applies, before applying any of it. Work that asked for the
 * root's opening is a cold walk: every entry from the opening to the tip was delivered, and the last genesis get it
 * sent was answered; one that sent none needs evidence that its process checked genesis before (`checkedBefore`). A
 * walk sent again reads genesis again. Other work is a catch-up of the suffix it asked for: every entry of it was
 * delivered, and `seq` is in it.
 */
function chainAuthenticated(sent, root, seq, deliveredAt, checkedBefore) {
  const keys = keysSeen(sent, deliveredAt);
  const lowest = lowestAsked(sent, root);
  if (lowest > root.opening.seq) return seq >= lowest && holdsRange(keys, root.epoch, lowest, root.tip.seq);
  const genesis = sent.filter((call) => call.key === GENESIS_KEY).at(-1);
  const genesisChecked = genesis === undefined ? checkedBefore() : bytesSeen(genesis, deliveredAt) !== null;
  return genesisChecked && holdsRange(keys, root.epoch, root.opening.seq, root.tip.seq);
}

/** Work is held to its deadline with a margin: one read that ended later may have been the last before it. */
const MARGIN_MS = 50;

/**
 * The work an invocation was in when it sent `call`: the last one the engine said it began (fault-store.js `phase`),
 * with the deadline it gave that work. What it says is itself checked against the contract (oracle-phases.js).
 */
export function phaseOf(oracle, call) {
  const began = (phase) => phase.invocation === call.invocation && phase.at < call.invokedAt;
  return oracle.phases.filter(began).at(-1);
}

/** How many entries the engine applies between two checks of its deadline (contract §3.4). */
const APPLIED_PER_CHECK = 1024;

/** The looks at the clock the invocation took after `order` and before its delivery, in order. */
export const looksAfter = (oracle, { invocation, deliveredAt = Infinity }, order) =>
  oracle.looks.filter((look) => look.invocation === invocation && look.after >= order && look.after < deliveredAt);

/**
 * Whether the engine saw the deadline of `work` pass while it applied the `count` entries its reads gave: it checks
 * its clock before the first of them and every so many after it, and one of those looks found the time over. A machine
 * that stands still for a moment ends so a work whose reads were all in time; a later look is no check of it.
 */
export function sawDeadlinePass(oracle, outcome, work, reads, count) {
  if (work === undefined) return false;
  const last = Math.max(...reads.map((call) => call.answeredAt));
  const checks = looksAfter(oracle, outcome, last).slice(0, Math.ceil(count / APPLIED_PER_CHECK));
  return checks.some((look) => look.ms >= work.endsAtMs);
}

/**
 * Whether the work on a root authenticated its entries through the tip, `seq` among them: no read of that work
 * answered as failed (a failed read stops a walk or a catch-up before anything of it is applied), every answered read
 * ended before the deadline of that work, be it readiness, a round or the reconciliation (phaseOf; a read the engine
 * did not send at its deadline leaves no call in the log), the engine did not find that deadline passed as it
 * applied them (sawDeadlinePass), and the chain it applies was delivered whole (chainAuthenticated).
 */
export function authenticatedFrom(oracle, outcome, read, seq) {
  const { deliveredAt } = outcome;
  const phase = phaseOf(oracle, read.call);
  const cutoff = (phase?.endsAtMs ?? Infinity) - MARGIN_MS;
  const sent = workOn(oracle, outcome.invocation, read.call, deliveredAt).filter((call) => call.op === 'get');
  const work = sent.filter((call) => seen(call, deliveredAt));
  if (work.some((call) => call.outcome !== 'ok' && call.outcome !== 'missing')) return false;
  if (work.some((call) => !(call.doneAtMs < cutoff))) return false;
  const count = read.root.tip.seq - Math.min(lowestAsked(sent, read.root), read.root.tip.seq) + 1;
  if (sawDeadlinePass(oracle, outcome, phase, work, count)) return false;
  const checkedBefore = () => genesisCheckedBefore(oracle, outcome, read.call);
  return chainAuthenticated(sent, read.root, seq, deliveredAt, checkedBefore);
}

/**
 * Whether the invocation could know the record at `seq` of `read`'s root by its delivery: the chain its replay needs
 * was delivered after that root read (chainAuthenticated: a cold walk needs the opening onwards and genesis; a
 * catch-up its suffix), whatever the deadline. A necessary condition for an answer it gives, never a proof that it
 * applied the record: bytes of the record's entry alone say neither that it is the first record nor how it replays.
 */
export function knowableFrom(oracle, outcome, read, seq) {
  const sent = workOn(oracle, outcome.invocation, read.call, outcome.deliveredAt).filter((call) => call.op === 'get');
  const checkedBefore = () => genesisCheckedBefore(oracle, outcome, read.call);
  return chainAuthenticated(sent, read.root, seq, outcome.deliveredAt, checkedBefore);
}

/**
 * The writes of the roots an invocation committed or saw committed: its root writes, the founding one included,
 * answered as done to it, or sent and then read back by a read answered to it.
 */
export function rootWrites(oracle, outcome) {
  const { invocation, deliveredAt } = outcome;
  const rootWrite = (call) => call.op !== 'get' && call.key === EPOCH_KEY;
  const writes = oracle.callsOf(invocation, deliveredAt).filter(rootWrite);
  const reads = oracle.seenBy(invocation, deliveredAt).filter((call) => bytesSeen(call, deliveredAt));
  const readBack = (write) => reads.some((call) => Buffer.from(call.returned).equals(write.bytes));
  const isDone = (write) => ['ok', 'created'].includes(seenOutcome(write, deliveredAt));
  const committed = (write) => isDone(write) || readBack(write);
  return writes.filter(committed).map((call) => ({ call, root: parse(call.bytes) }));
}

/** The first record of `id` at a root the invocation read, when `holds(oracle, outcome, read, seq)` says so. */
export function recordOfReads(oracle, outcome, id, holds) {
  for (const read of rootsRead(oracle, outcome.invocation, outcome.deliveredAt)) {
    if (!oracle.held(read.root)) continue;
    const record = oracle.stateOf(read.root).requests[id];
    if (record !== undefined && holds(oracle, outcome, read, record.seq)) return record;
  }
  return undefined;
}

/** Writes of an invocation that may have installed a candidate, or committed one, and have not been seen to fail. */
const UNSETTLED = new Set(['created', 'ambiguous', 'unsupported', null]);

/** Whether the invocation later read the key of `attempt` and found other bytes there (create-only: one object). */
function disproved(oracle, attempt, call, deliveredAt) {
  const later = oracle.seenBy(call.invocation, deliveredAt).filter((next) => next.invokedAt > call.invokedAt);
  return later.some(
    (next) => next.key === attempt.key && bytesSeen(next, deliveredAt) && digestBytes(next.returned) !== attempt.digest,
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
