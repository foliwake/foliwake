// The history oracle of the catalog journal (docs/contracts/media-catalog.md §3.4): assertions over the history that
// oracle-history.js reconstructs. Each commit, read and status is held to what its own invocation observed before its
// answer was delivered, and to the reference readers' state at the roots it observed. For a healthy run (only faults
// the store contract allows: lost replies, unavailable calls, delayed writes).
import assert from 'node:assert/strict';

import { digestRecord } from '@foliwake/versioned-repository/canonical';

import {
  GENESIS_KEY,
  Oracle,
  candidateOf,
  carriesRequest,
  establishedRecord,
  keyOf,
  parse,
  rootsRead,
  summaryOf,
  unresolvedAttempts,
} from './oracle-history.js';
import { timeOfRequestId } from './reference-entry.js';
import { applyEntry, replay } from './reference-replay.js';
import { EPOCH_KEY, MAX_SEQ } from './reference-store.js';

export { Oracle, establishedRecord, keyOf, unresolvedAttempts } from './oracle-history.js';

function checkSubmitted(oracle, outcome) {
  const { invocation, request, error, deliveredAt } = outcome;
  const mine = oracle.callsOf(invocation, deliveredAt).filter((call) => {
    const attempt = call.op === 'get' ? null : candidateOf(oracle, call);
    return attempt !== null && carriesRequest(attempt.entry, request);
  });
  if (error?.details?.submitted === false) {
    const applied = mine.filter((call) => call.appliedAt !== null);
    const keys = applied.map((call) => call.key);
    assert.deepEqual(keys, [], `${invocation}: submitted false, but its write applied`);
  }
  if (error?.details?.submitted === 'maybe') {
    const open = unresolvedAttempts(oracle, outcome);
    assert.ok(open.length > 0, `${invocation}: submitted maybe, but every write of its own was settled`);
  }
}

/** The answer a first record gives: applied or void with its sequence, or the reuse of the id. */
function answerOfRecord(record, request) {
  if (record.payload !== request.payload) return 'CATALOG_REQUEST_REUSED';
  const answer = record.result === 'applied' ? { result: 'applied' } : { result: 'void', reason: record.reason };
  return JSON.stringify({ ...answer, seq: record.seq });
}

const answerOfOutcome = (outcome) => (outcome.answer ? JSON.stringify(outcome.answer) : outcome.error.code);

/**
 * What the process of an outcome already answered for the same request id: a committed fact it holds in memory. An
 * earlier applied or void answer names the record (with that request's payload); an earlier reuse says only that
 * the record has another payload than that request's.
 */
function processAnswer(outcomes, outcome) {
  const sameProcess = (other) => other.process !== undefined && other.process === outcome.process;
  const earlier = outcomes.filter(
    (other) => sameProcess(other) && other.deliveredAt < outcome.deliveredAt && other.request.id === outcome.request.id,
  );
  for (const other of earlier) {
    if (other.answer) {
      const { result, reason, seq } = other.answer;
      return answerOfRecord({ result, reason, seq, payload: other.request.payload }, outcome.request);
    }
    const reused = other.error?.code === 'CATALOG_REQUEST_REUSED';
    if (reused && other.request.payload === outcome.request.payload) return 'CATALOG_REQUEST_REUSED';
  }
  return undefined;
}

function checkEstablished(oracle, outcome, outcomes) {
  const record = establishedRecord(oracle, outcome);
  const name = `${outcome.invocation}: established`;
  if (record !== undefined) assert.equal(answerOfOutcome(outcome), answerOfRecord(record, outcome.request), name);
  if (oracle.callsOf(outcome.invocation, outcome.deliveredAt).length > 0) return;
  const known = processAnswer(outcomes, outcome);
  if (known !== undefined) assert.equal(answerOfOutcome(outcome), known, `${outcome.invocation}: from its process`);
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
  const calls = oracle.callsOf(outcome.invocation, outcome.deliveredAt);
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

/** The entry `request` would be after `last` (null before entry 1), in `last`'s epoch or `epoch`. */
function entryAfter(scope, last, request, epoch = last?.epoch) {
  const at = timeOfRequestId(request.id);
  return {
    schema: 'catalog-entry/1',
    scope,
    epoch,
    seq: (last?.seq ?? 0) + 1,
    prev: last === null ? null : digestRecord(last),
    request: { id: request.id, at, by: request.by, payload: request.payload },
    job: null,
    changes: request.changes,
  };
}

/** The reason the reference replay makes `request` void as the entry after `last` on `state`; null when it applies. */
function voidAfter(state, last, entry) {
  const record = applyEntry(state, entry, digestRecord(last)).requests[entry.request.id];
  return record.result === 'void' ? record.reason : null;
}

/** The reason of the request as the entry after the tip of `root`. */
export function referenceVoid(oracle, root, request) {
  const tip = oracle.entries.get(keyOf(root.epoch, root.tip.seq)).record;
  return voidAfter(oracle.stateOf(root), tip, entryAfter(oracle.scope, tip, request));
}

/** The reason of the request as entry 2 of a journal founded for it: after an opening at the request's time. */
function emptyStateVoid(oracle, request) {
  const at = timeOfRequestId(request.id);
  const changes = [{ op: 'epoch.open', previous: null, last_seq: 0, last_entry: null }];
  const founding = { id: `rq_${at.replace(/[-:]/g, '')}_zzzzzzzzzzzz`, by: request.by, payload: digestRecord(changes) };
  const opening = entryAfter(oracle.scope, null, { ...founding, changes }, 'ep_0v3k8m2q7x1c5b9n4d6f');
  return voidAfter(replay(oracle.scope, [opening]), opening, entryAfter(oracle.scope, opening, request));
}

/** A refusal matches preflight by the reference at the last root it read, or on the empty state with no root. */
function checkRefusal(oracle, outcome) {
  if (!REFUSAL_CODES.has(outcome.error?.code)) return;
  const roots = rootsRead(oracle, outcome.invocation, outcome.deliveredAt);
  const root = roots.at(-1)?.root;
  const reason =
    root === undefined ? emptyStateVoid(oracle, outcome.request) : referenceVoid(oracle, root, outcome.request);
  const name = `${outcome.invocation}: ${outcome.error.code}`;
  assert.ok(reason !== null, `${name}, but the request applies where it was judged`);
  assert.ok(REFUSALS[reason].includes(outcome.error.code), `${name} for ${reason}`);
}

/** Creates only ever land above the tip of the root the store held when they were applied (create-only, I2). */
function checkCreatesAboveTip(oracle) {
  for (const [key, { at }] of oracle.entries) {
    const [, epoch, seq] = /\/(ep_[^/]+)\/(\d{12})\.json$/.exec(key);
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
    checkEstablished(oracle, outcome, outcomes);
    checkCommitted(oracle, outcome);
    checkSubmitted(oracle, outcome);
    checkUnavailable(oracle, outcome);
    checkRefusal(oracle, outcome);
  }
  checkCreatesAboveTip(oracle);
  return oracle;
}

/** The last root an invocation read before its answer: the root, or null when its last root read found none. */
function observedRoot(oracle, invocation, deliveredAt) {
  const reads = oracle.callsOf(invocation, deliveredAt).filter((call) => call.op === 'get' && call.key === EPOCH_KEY);
  const answered = reads.filter((call) => call.outcome === 'ok' || call.outcome === 'missing');
  assert.ok(answered.length > 0, `${invocation}: answered with no root read answered`);
  const last = answered.at(-1);
  return last.returned ? parse(last.returned) : null;
}

/** A read answers the state at the root its own invocation read, and names that root. */
export function checkRead(oracle, { invocation, read, deliveredAt }) {
  const root = observedRoot(oracle, invocation, deliveredAt);
  assert.deepEqual(read.root, root === null ? null : summaryOf(root), `${invocation}: the root a read names`);
  assert.equal(digestRecord(read.state), digestRecord(oracle.stateOf(root)), `${invocation}: the state at its root`);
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

/** An uninitialized status read no root, and names how far a bootstrap went as its genesis read found it. */
function checkUninitialized(oracle, invocation, status, deliveredAt) {
  const calls = oracle.callsOf(invocation, deliveredAt);
  const genesis = calls.filter((call) => call.op === 'get' && call.key === GENESIS_KEY).at(-1);
  assert.ok(genesis && (genesis.outcome === 'ok' || genesis.outcome === 'missing'), `${invocation}: genesis unread`);
  assert.equal(status.bootstrap, genesis.returned ? 'incomplete' : 'none', `${invocation}: the bootstrap it read`);
}

/** A pending or unknown status agrees with the successor key as its get found it, and none is read at the end. */
function checkObservedStatus(invocation, status, root, request, got) {
  if (root.tip.seq >= MAX_SEQ) {
    assert.equal(got, undefined, `${invocation}: a successor get at the last sequence`);
    return assert.equal(status.status, 'unknown');
  }
  assert.ok(got && (got.outcome === 'ok' || got.outcome === 'missing'), `${invocation}: no successor read answered`);
  const candidate = got.returned ? parse(got.returned) : undefined;
  const matching = candidate !== undefined && carriesRequest(candidate, request);
  assert.equal(status.status === 'pending', matching, `${invocation}: ${status.status} against the successor it read`);
  if (status.status === 'pending') assert.equal(status.seq, root.tip.seq + 1, `${invocation}: the pending sequence`);
}

/**
 * A status agrees with what its own invocation observed: the root it read (named in full), the committed record
 * there with no successor get, or the successor key as its get found it; uninitialized means its root read found
 * none, and the bootstrap it names is the one genesis showed.
 */
export function checkStatus(oracle, { invocation, request, status, deliveredAt = Infinity }) {
  const root = observedRoot(oracle, invocation, deliveredAt);
  if (root === null) {
    assert.equal(status.status, 'uninitialized', `${invocation}: ${status.status} with no root`);
    return checkUninitialized(oracle, invocation, status, deliveredAt);
  }
  assert.deepEqual(status.root, summaryOf(root), `${invocation}: the root a status names`);
  const record = oracle.stateOf(root).requests[request.id];
  const successor = keyOf(root.epoch, root.tip.seq + 1);
  const calls = oracle.callsOf(invocation, deliveredAt);
  const got = calls.filter((call) => call.op === 'get' && call.key === successor).at(-1);
  if (['applied', 'void', 'reused'].includes(status.status)) {
    checkCommittedStatus(invocation, status, record, request);
    return assert.equal(got, undefined, `${invocation}: a committed status made a successor get`);
  }
  assert.equal(record, undefined, `${invocation}: ${status.status}, but its root holds a record`);
  checkObservedStatus(invocation, status, root, request, got);
}
