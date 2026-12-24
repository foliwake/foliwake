// The history oracle of the catalog journal (docs/contracts/media-catalog.md §3.4): assertions over the history that
// oracle-history.js reconstructs. Each commit, read and status is held to what its own invocation observed before its
// answer was delivered, to what its process had authenticated before it (any of its earlier commits, reads and
// statuses), and to the reference readers' state at the roots it observed. For a healthy run (only faults the store
// contract allows: lost replies, unavailable calls, delayed writes).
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
  seen,
  seenOutcome,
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

/** The first record of `id` at the root a delivered read or status of the process had brought its state to. */
function recordAtObservedRoot(oracle, other, id) {
  if (other.read === undefined && other.status?.root === undefined) return undefined;
  const root = observedRoot(oracle, other.invocation, other.deliveredAt);
  return root === null ? undefined : oracle.stateOf(root).requests[id];
}

/**
 * What one earlier operation of the process taught it of the outcome's request id: an answer of that id; a record its
 * commit of any request established (a replay applies every entry, not only its own); or the state at the root a
 * read or a status brought the process to.
 */
function learnedFrom(oracle, other, outcome) {
  const { id } = outcome.request;
  const observing = other.read !== undefined || other.status !== undefined;
  if (!observing) {
    const answered = answeredBefore(other, outcome);
    if (answered !== undefined) return answered;
  }
  const record = observing ? recordAtObservedRoot(oracle, other, id) : establishedRecord(oracle, other, id);
  return record === undefined ? undefined : answerOfRecord(record, outcome.request);
}

/** Whether another operation of the process ran while the outcome waited: it may have expired in the queue. */
function waitedInQueue(outcome, history) {
  if (outcome.startedAt === undefined) return false;
  const overlaps = (other) => other.startedAt < outcome.deliveredAt && other.deliveredAt > outcome.startedAt;
  return history.some((other) => other !== outcome && other.process === outcome.process && overlaps(other));
}

/**
 * What the process of an outcome held authenticated when the outcome started: a committed fact it keeps in memory,
 * from any of its operations delivered before (commits of any request, reads and statuses).
 */
function processAnswer(oracle, history, outcome) {
  const sameProcess = (other) => other.process !== undefined && other.process === outcome.process;
  const started = outcome.startedAt ?? outcome.deliveredAt;
  const earlier = history.filter((other) => sameProcess(other) && other.deliveredAt < started);
  for (const other of earlier) {
    const known = learnedFrom(oracle, other, outcome);
    if (known !== undefined) return known;
  }
  return undefined;
}

/**
 * The answer an invocation established itself must be its answer. One that made no store call took its answer from
 * its process's memory, unless it expired in the queue behind another operation of the process: then a record the
 * process had authenticated before is its answer.
 */
function checkEstablished(oracle, outcome, history) {
  const record = establishedRecord(oracle, outcome);
  const name = `${outcome.invocation}: established`;
  if (record !== undefined) assert.equal(answerOfOutcome(outcome), answerOfRecord(record, outcome.request), name);
  if (oracle.callsOf(outcome.invocation, outcome.deliveredAt).length > 0) return;
  if (waitedInQueue(outcome, history)) return;
  const known = processAnswer(oracle, history, outcome);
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
  const known = (call) => seenOutcome(call, outcome.deliveredAt);
  const unknown = calls.some((call) => ['ambiguous', 'unavailable', null].includes(known(call)));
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

/**
 * The assertions of a healthy run, for every outcome of a commit (§3.4) and the history as a whole. `others` are the
 * delivered reads and statuses of the run, with their processes: what they authenticated is held by their process.
 */
export function checkHealthyRun(store, scope, outcomes, others = []) {
  const oracle = new Oracle(store, scope);
  const history = [...outcomes, ...others];
  for (const outcome of outcomes) {
    const found = outcome.error?.details?.found;
    assert.notEqual(outcome.error?.code, 'CATALOG_INTEGRITY', `${outcome.invocation}: ${found}`);
    checkEstablished(oracle, outcome, history);
    checkCommitted(oracle, outcome);
    checkSubmitted(oracle, outcome);
    checkUnavailable(oracle, outcome);
    checkRefusal(oracle, outcome);
  }
  checkCreatesAboveTip(oracle);
  return oracle;
}

/**
 * The last root an invocation was answered by a read before its answer: the root, or null when that read found none.
 * A read answered after the delivery (or after the invocation gave it up) observed nothing for it.
 */
function observedRoot(oracle, invocation, deliveredAt) {
  const reads = oracle.seenBy(invocation, deliveredAt).filter((call) => call.op === 'get' && call.key === EPOCH_KEY);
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
  const calls = oracle.seenBy(invocation, deliveredAt);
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
  const sent = oracle.callsOf(invocation, deliveredAt).filter((call) => call.op === 'get' && call.key === successor);
  const got = sent.filter((call) => seen(call, deliveredAt)).at(-1);
  if (['applied', 'void', 'reused'].includes(status.status)) {
    checkCommittedStatus(invocation, status, record, request);
    return assert.equal(sent.at(-1), undefined, `${invocation}: a committed status made a successor get`);
  }
  assert.equal(record, undefined, `${invocation}: ${status.status}, but its root holds a record`);
  checkObservedStatus(invocation, status, root, request, got);
}
