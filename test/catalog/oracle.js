// The history oracle of the catalog journal (docs/contracts/media-catalog.md §3.4): from the log of a fault store
// (fault-store.js) it knows every root the store held and when, every entry created, and what each invocation read
// and wrote, so it can say what that invocation was allowed to answer. Assertions are made per invocation and logical
// request, for a healthy run (only faults the store contract allows: lost replies, unavailable calls, delayed writes).
import assert from 'node:assert/strict';

import { digestBytes, digestRecord } from '@foliwake/versioned-repository/canonical';

import { timeOfRequestId } from './reference-entry.js';
import { applyEntry, replay } from './reference-replay.js';
import { EPOCH_KEY, MAX_SEQ, readStore } from './reference-store.js';

const ENTRY_KEY = /catalog\/v1\/journal\/(ep_[0-9a-hjkmnp-tv-z]{20})\/(\d{12})\.json$/;
const parse = (bytes) => JSON.parse(Buffer.from(bytes).toString('utf8'));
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

  /** The state the chain of `root` replays to, by the reference readers. */
  stateOf(root) {
    if (root === null) return replay(this.scope, []);
    const map = new Map([...this.entries].map(([key, { record }]) => [key, record]));
    map.set(EPOCH_KEY, root);
    map.set('catalog/v1/genesis.json', parse(this.genesis.bytes));
    return replay(this.scope, readStore(map, this.scope).entries);
  }

  /** The root of a generation, as the store held it. */
  rootOfGeneration(generation) {
    return this.roots.map(({ root }) => root).find((root) => root.generation === generation) ?? null;
  }

  /** The first record of `id` at the latest root. */
  finalRecord(id) {
    return this.stateOf(this.roots.at(-1)?.root ?? null).requests[id];
  }

  /** The calls of one invocation. */
  callsOf(invocation) {
    return this.store.log.filter((call) => call.invocation === invocation);
  }
}

/** Whether an entry carries `request`: its id and its payload. */
const carriesRequest = (entry, request) => entry.request.id === request.id && entry.request.payload === request.payload;

/** The candidate a logged write would install or commit: the entry itself, or the entry a root write names. */
function candidateOf(oracle, call) {
  if (call.op === 'putCreateOnly' && ENTRY_KEY.test(call.key)) {
    return { key: call.key, digest: digestBytes(call.bytes), entry: parse(call.bytes) };
  }
  if (call.op !== 'putIfMatch' || call.key !== EPOCH_KEY) return null;
  const root = parse(call.bytes);
  const key = keyOf(root.epoch, root.tip.seq);
  const entry = oracle.entries.get(key)?.record;
  return entry === undefined ? null : { key, digest: root.tip.entry, entry };
}

/** Writes of an invocation that may have installed or committed a candidate of its request. */
const UNSETTLED = new Set(['created', 'ok', 'ambiguous', 'unsupported', null]);

/** Whether the invocation later read the key of `attempt` and found other bytes there (create-only: one object). */
function disproved(oracle, attempt, call) {
  return oracle
    .callsOf(call.invocation)
    .some(
      (later) =>
        later.op === 'get' &&
        later.key === attempt.key &&
        later.invokedAt > call.invokedAt &&
        later.returned !== null &&
        later.returned !== undefined &&
        digestBytes(later.returned) !== attempt.digest,
    );
}

/** The writes of the invocation carrying its request that nothing the invocation observed has settled. */
export function unresolvedAttempts(oracle, invocation, request) {
  const open = [];
  for (const call of oracle.callsOf(invocation)) {
    if (call.op === 'get' || !UNSETTLED.has(call.outcome)) continue;
    const attempt = candidateOf(oracle, call);
    if (attempt === null || !carriesRequest(attempt.entry, request)) continue;
    if (!disproved(oracle, attempt, call)) open.push(call);
  }
  return open;
}

function checkSubmitted(oracle, outcome) {
  const { invocation, request, error } = outcome;
  const mine = oracle.callsOf(invocation).filter((call) => {
    const attempt = call.op === 'get' ? null : candidateOf(oracle, call);
    return attempt !== null && carriesRequest(attempt.entry, request);
  });
  if (error?.details?.submitted === false) {
    const applied = mine.filter((call) => call.appliedAt !== null);
    assert.deepEqual(
      applied.map((call) => call.key),
      [],
      `${invocation}: submitted false, but its write applied`,
    );
  }
  if (error?.details?.submitted === 'maybe') {
    const open = unresolvedAttempts(oracle, invocation, request);
    assert.ok(open.length > 0, `${invocation}: submitted maybe, but every write of its own was settled`);
  }
}

/** The roots an invocation read, in order: the root, and the call that read it. */
function rootsRead(oracle, invocation) {
  return oracle
    .callsOf(invocation)
    .filter((call) => call.op === 'get' && call.key === EPOCH_KEY && call.returned)
    .map((call) => ({ call, root: parse(call.returned) }));
}

/** The calls of an invocation after `from` and before the next root read (the work done on that root). */
function workOn(oracle, invocation, from) {
  const calls = oracle.callsOf(invocation).filter((call) => call.invokedAt > from.invokedAt);
  const next = calls.findIndex((call) => call.op === 'get' && call.key === EPOCH_KEY);
  return next < 0 ? calls : calls.slice(0, next);
}

/**
 * Whether the work on `root` authenticated its entries from `seq` to the tip: every one read, no read of that work
 * failed (a failed read stops a walk or a catch-up before anything of it is applied), and it ended before `cutoffMs`
 * (a read the engine did not send at its deadline leaves no call in the log).
 */
function authenticatedFrom(oracle, invocation, read, seq, cutoffMs) {
  const work = workOn(oracle, invocation, read.call).filter((call) => call.op === 'get');
  if (work.some((call) => call.outcome !== 'ok' && call.outcome !== 'missing')) return false;
  if (work.some((call) => !(call.doneAtMs < cutoffMs))) return false;
  const keys = new Set(work.filter((call) => call.returned).map((call) => call.key));
  for (let at = seq; at <= read.root.tip.seq; at += 1) if (!keys.has(keyOf(read.root.epoch, at))) return false;
  return true;
}

/**
 * The first record of the request that the invocation's own reads established, if they did before `cutoffMs` (the
 * earliest deadline of its work; Infinity when the caller knows of none).
 */
export function establishedRecord(oracle, invocation, request, cutoffMs = Infinity) {
  for (const read of rootsRead(oracle, invocation)) {
    if (oracle.rootOfGeneration(read.root.generation) === null) continue;
    const record = oracle.stateOf(read.root).requests[request.id];
    if (record !== undefined && authenticatedFrom(oracle, invocation, read, record.seq, cutoffMs)) return record;
  }
  return undefined;
}

/** The answer a first record gives: applied or void with its sequence, or the reuse of the id. */
function answerOfRecord(record, request) {
  if (record.payload !== request.payload) return 'CATALOG_REQUEST_REUSED';
  return JSON.stringify(
    record.result === 'applied'
      ? { result: 'applied', seq: record.seq }
      : {
          result: 'void',
          reason: record.reason,
          seq: record.seq,
        },
  );
}

const answerOfOutcome = (outcome) => (outcome.answer ? JSON.stringify(outcome.answer) : outcome.error.code);

function checkEstablished(oracle, outcome) {
  const record = establishedRecord(oracle, outcome.invocation, outcome.request, outcome.cutoffMs ?? Infinity);
  if (record === undefined) return;
  assert.equal(answerOfOutcome(outcome), answerOfRecord(record, outcome.request), `${outcome.invocation}: established`);
}

function checkCommitted(oracle, outcome) {
  const { invocation, request, answer, error, deliveredAt } = outcome;
  const record = oracle.finalRecord(request.id);
  if (answer) {
    assert.ok(record, `${invocation}: answered ${answer.result} without a record`);
    assert.deepEqual([record.seq, record.payload, record.result], [answer.seq, request.payload, answer.result]);
    if (answer.result === 'void') assert.equal(record.reason, answer.reason);
    assert.ok(oracle.rootAt(deliveredAt).tip.seq >= answer.seq, `${invocation}: answered before its commit`);
  }
  if (error?.code === 'CATALOG_REQUEST_REUSED') {
    const atDelivery = oracle.stateOf(oracle.rootAt(deliveredAt)).requests[request.id];
    assert.ok(atDelivery && atDelivery.payload !== request.payload, `${invocation}: reused with no such record yet`);
  }
}

function checkUnavailable(oracle, outcome) {
  if (outcome.error?.code !== 'STORE_UNAVAILABLE') return;
  const calls = oracle.callsOf(outcome.invocation);
  const unknown = calls.some((call) => ['ambiguous', 'unavailable', null].includes(call.outcome));
  assert.ok(unknown, `${outcome.invocation}: STORE_UNAVAILABLE after no unknown read`);
}

/** The refusal codes a void reason gives a writer (refusals.ts). */
const REFUSALS = {
  'request-expired': ['CATALOG_REQUEST_EXPIRED'],
  'unknown-item': ['CATALOG_UNKNOWN_ITEM'],
  'item-changed': ['CATALOG_ITEM_CHANGED'],
  'item-exists': ['CATALOG_ITEM_EXISTS'],
  'name-taken': ['CATALOG_NAME_TAKEN', 'CATALOG_NAME_IS_ALIAS'],
  'same-path': ['CATALOG_SAME_PATH'],
  'kind-differs': ['CATALOG_KIND_DIFFERS'],
};
const REFUSAL_CODES = new Set(Object.values(REFUSALS).flat());

/** The reason the reference replay gives the request as the entry after `root`: void, or null when it applies. */
export function referenceVoid(oracle, root, request) {
  const state = oracle.stateOf(root);
  const tip = oracle.entries.get(keyOf(root.epoch, root.tip.seq)).record;
  const at = timeOfRequestId(request.id);
  const changes = request.changes;
  const entry = {
    ...tip,
    seq: root.tip.seq + 1,
    prev: root.tip.entry,
    request: { id: request.id, at, by: request.by, payload: request.payload },
    changes,
  };
  const after = applyEntry(state, entry, root.tip.entry);
  const record = after.requests[request.id];
  return record.result === 'void' ? record.reason : null;
}

/** A refusal matches preflight on the reference state at the last root the invocation read before it refused. */
function checkRefusal(oracle, outcome) {
  if (!REFUSAL_CODES.has(outcome.error?.code)) return;
  const roots = rootsRead(oracle, outcome.invocation);
  if (roots.length === 0) return;
  const { root } = roots.at(-1);
  const reason = referenceVoid(oracle, root, outcome.request);
  assert.ok(reason !== null, `${outcome.invocation}: ${outcome.error.code}, but the request applies at its root`);
  assert.ok(
    REFUSALS[reason].includes(outcome.error.code),
    `${outcome.invocation}: ${outcome.error.code} for ${reason}`,
  );
}

/** Creates only ever land above the tip of the root the store held when they were applied (create-only, I2). */
function checkCreatesAboveTip(oracle) {
  for (const [key, { at }] of oracle.entries) {
    const [, epoch, seq] = ENTRY_KEY.exec(key);
    const root = oracle.rootAt(at);
    if (root === null || root.epoch !== epoch) continue;
    assert.ok(Number(seq) > root.tip.seq, `${key} was created at or below the tip ${root.tip.seq}`);
  }
}

/** The assertions of a healthy run, for every outcome of a commit (§3.4) and the history as a whole. */
export function checkHealthyRun(store, scope, outcomes) {
  const oracle = new Oracle(store, scope);
  for (const outcome of outcomes) {
    const found = outcome.error?.details?.found;
    assert.notEqual(outcome.error?.code, 'CATALOG_INTEGRITY', `${outcome.invocation}: ${found}`);
    checkEstablished(oracle, outcome);
    checkCommitted(oracle, outcome);
    checkSubmitted(oracle, outcome);
    checkUnavailable(oracle, outcome);
    checkRefusal(oracle, outcome);
  }
  checkCreatesAboveTip(oracle);
  return oracle;
}

/** A read answers the state of the root it names. */
export function checkRead(oracle, read) {
  const root = read.root === null ? null : oracle.rootOfGeneration(read.root.generation);
  assert.equal(digestRecord(read.state), digestRecord(oracle.stateOf(root)), 'a read is the state at its root');
}

/** What a committed status says of its record: the payload decides reuse; then the result and its reason. */
function checkCommittedStatus(invocation, status, record, request) {
  assert.ok(record, `${invocation}: ${status.status} without a record at its root`);
  assert.equal(record.seq, status.seq);
  if (status.status === 'reused') return assert.notEqual(record.payload, request.payload, `${invocation}: reused`);
  assert.equal(record.payload, request.payload, `${invocation}: ${status.status} of another payload`);
  assert.equal(record.result, status.status, `${invocation}: ${status.status} of a ${record.result} record`);
  if (status.status === 'void') assert.equal(record.reason, status.reason);
}

/** An uninitialized status read no root. */
function checkUninitialized(oracle, invocation) {
  const rootReads = oracle.callsOf(invocation).filter((call) => call.op === 'get' && call.key === EPOCH_KEY);
  assert.ok(rootReads.length > 0 && rootReads.every((call) => !call.returned), `${invocation}: a root was read`);
}

/** A pending or unknown status agrees with the successor key as its get found it, and none is read at the end. */
function checkObservedStatus(oracle, invocation, status, root, request, got) {
  if (root.tip.seq >= MAX_SEQ) {
    assert.equal(got, undefined, `${invocation}: a successor get at the last sequence`);
    return assert.equal(status.status, 'unknown');
  }
  assert.ok(got, `${invocation}: ${status.status} without a successor get`);
  const candidate = got.returned ? parse(got.returned) : undefined;
  const matching = candidate !== undefined && carriesRequest(candidate, request);
  assert.equal(status.status === 'pending', matching, `${invocation}: ${status.status} against the successor it read`);
}

/**
 * A status agrees with what it observed: a committed answer is the record at its root, with no successor get; a
 * pending or unknown answer agrees with the successor key as the log shows it; uninitialized means no root was read.
 */
export function checkStatus(oracle, { invocation, request, status }) {
  if (status.status === 'uninitialized') return checkUninitialized(oracle, invocation);
  const root = oracle.rootOfGeneration(status.root.generation);
  const record = oracle.stateOf(root).requests[request.id];
  const successor = keyOf(root.epoch, root.tip.seq + 1);
  const got = oracle.callsOf(invocation).find((call) => call.op === 'get' && call.key === successor);
  if (['applied', 'void', 'reused'].includes(status.status)) {
    checkCommittedStatus(invocation, status, record, request);
    return assert.equal(got, undefined, `${invocation}: a committed status made a successor get`);
  }
  assert.equal(record, undefined, `${invocation}: ${status.status}, but its root holds a record`);
  checkObservedStatus(oracle, invocation, status, root, request, got);
}
