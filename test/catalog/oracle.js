// The history oracle of the catalog journal (docs/contracts/media-catalog.md §3.4): from the log of a fault store
// (fault-store.js) it knows every root the store held and when, and every entry created, so it can say what any
// invocation was allowed to answer. Assertions are made per invocation and logical request, for a healthy run (only
// faults the store contract allows: lost replies, unavailable calls, delayed writes).
import assert from 'node:assert/strict';

import { digestRecord } from '@foliwake/versioned-repository/canonical';

import { replay } from './reference-replay.js';
import { EPOCH_KEY, readStore } from './reference-store.js';

const ENTRY_KEY = /catalog\/v1\/journal\/(ep_[0-9a-hjkmnp-tv-z]{20})\/(\d{12})\.json$/;
const parse = (bytes) => JSON.parse(Buffer.from(bytes).toString('utf8'));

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

  /** The first record of `id` at the latest root. */
  finalRecord(id) {
    return this.stateOf(this.roots.at(-1)?.root ?? null).requests[id];
  }

  /** The calls of one invocation. */
  callsOf(invocation) {
    return this.store.log.filter((call) => call.invocation === invocation);
  }
}

const keyOf = (epoch, seq) => `catalog/v1/journal/${epoch}/${String(seq).padStart(12, '0')}.json`;

/** Whether an entry carries `request`: its id and its payload. */
const carriesRequest = (entry, request) => entry.request.id === request.id && entry.request.payload === request.payload;

/** Whether a logged write carries a candidate of `request`: the candidate itself, or a root write naming it. */
function carries(oracle, call, request) {
  if (call.op === 'putCreateOnly' && ENTRY_KEY.test(call.key)) return carriesRequest(parse(call.bytes), request);
  if (call.op !== 'putIfMatch' || call.key !== EPOCH_KEY) return false;
  const root = parse(call.bytes);
  const entry = oracle.entries.get(keyOf(root.epoch, root.tip.seq))?.record;
  return entry !== undefined && digestRecord(entry) === root.tip.entry && carriesRequest(entry, request);
}

/** Writes of an invocation that may have installed or committed a candidate of its request. */
const UNSETTLED = new Set(['created', 'ok', 'ambiguous', 'unsupported', null]);

function checkSubmitted(oracle, outcome) {
  const { invocation, request, error } = outcome;
  const mine = oracle.callsOf(invocation).filter((call) => call.op !== 'get' && carries(oracle, call, request));
  if (error?.details?.submitted === false) {
    const applied = mine.filter((call) => call.appliedAt !== null);
    assert.deepEqual(
      applied.map((call) => call.key),
      [],
      `${invocation}: submitted false, but its write applied`,
    );
  }
  if (error?.details?.submitted === 'maybe') {
    const open = mine.filter((call) => UNSETTLED.has(call.outcome));
    assert.ok(open.length > 0, `${invocation}: submitted maybe without an unsettled write of its own`);
  }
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
    assert.ok(record && record.payload !== request.payload, `${invocation}: reused without another first record`);
  }
}

function checkUnavailable(oracle, outcome) {
  if (outcome.error?.code !== 'STORE_UNAVAILABLE') return;
  const unknown = oracle
    .callsOf(outcome.invocation)
    .some((call) => ['ambiguous', 'unavailable', null].includes(call.outcome));
  assert.ok(unknown, `${outcome.invocation}: STORE_UNAVAILABLE after no unknown read`);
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
    assert.notEqual(
      outcome.error?.code,
      'CATALOG_INTEGRITY',
      `${outcome.invocation}: ${outcome.error?.details?.found}`,
    );
    checkCommitted(oracle, outcome);
    checkSubmitted(oracle, outcome);
    checkUnavailable(oracle, outcome);
  }
  checkCreatesAboveTip(oracle);
  return oracle;
}

/** A read answers the state of the root it names. */
export function checkRead(oracle, read) {
  const root = oracle.roots.map(({ root }) => root).find((r) => r.generation === read.root?.generation);
  const expected = oracle.stateOf(read.root === null ? null : root);
  assert.equal(digestRecord(read.state), digestRecord(expected), 'a read is the state at its root');
}

/**
 * A status agrees with what it observed: a committed answer is the record at its root, with no successor get; a
 * pending or unknown answer agrees with the successor key as the log shows it when that get was applied.
 */
export function checkStatus(oracle, { invocation, request, status }) {
  const calls = oracle.callsOf(invocation);
  const root = oracle.roots.map(({ root }) => root).find((r) => r.generation === status.root?.generation);
  if (status.status === 'uninitialized') return;
  const record = oracle.stateOf(root).requests[request.id];
  const successor = keyOf(root.epoch, root.tip.seq + 1);
  const got = calls.find((call) => call.op === 'get' && call.key === successor);
  if (['applied', 'void', 'reused'].includes(status.status)) {
    assert.ok(record, `${invocation}: ${status.status} without a record at its root`);
    assert.equal(record.seq, status.seq);
    assert.equal(got, undefined, `${invocation}: a committed status made a successor get`);
    return;
  }
  assert.equal(record, undefined, `${invocation}: ${status.status}, but its root holds a record`);
  assert.ok(got, `${invocation}: ${status.status} without a successor get`);
  const candidate = got.outcome === 'ok' ? oracle.entries.get(successor)?.record : undefined;
  const matching = candidate !== undefined && carriesRequest(candidate, request);
  assert.equal(status.status === 'pending', matching, `${invocation}: ${status.status} against the successor it read`);
}
