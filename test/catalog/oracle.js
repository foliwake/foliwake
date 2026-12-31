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
  keyOf,
  parse,
  rootsRead,
  seen,
  seenOutcome,
  summaryOf,
  unresolvedAttempts,
} from './oracle-history.js';
import { answerOfRecord, processAnswer, waitedInQueue } from './oracle-memory.js';
import { expiredAtItsTurn, readinessRanOut } from './oracle-deadlines.js';
import { checkPhases } from './oracle-phases.js';
import { checkCatchUps, establishedRecord, hasLostState, knowableRecord } from './oracle-proposals.js';
import { schemaOf, timeOfRequestId } from './reference-entry.js';
import { applyEntry, replay } from './reference-replay.js';
import { EPOCH_KEY, MAX_SEQ } from './reference-store.js';

export { Oracle, keyOf, unresolvedAttempts } from './oracle-history.js';
export { establishedRecord } from './oracle-proposals.js';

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

const answerOfOutcome = (outcome) => (outcome.answer ? JSON.stringify(outcome.answer) : outcome.error.code);

/**
 * The answer an invocation established itself must be its answer. One that made no store call took its answer from
 * its process's memory: a record the process had authenticated before it took the queue is its answer. It is not when
 * the commit expired in the queue, behind an operation ahead of it or by a look at the clock that came too late, nor
 * when an operation before it lost the state to its deadline, and nothing replayed the journal since.
 */
function checkEstablished(oracle, outcome, history) {
  const record = establishedRecord(oracle, outcome);
  const name = `${outcome.invocation}: established`;
  if (record !== undefined) assert.equal(answerOfOutcome(outcome), answerOfRecord(record, outcome.request), name);
  if (oracle.callsOf(outcome.invocation, outcome.deliveredAt).length > 0) return;
  if (waitedInQueue(outcome, history) || expiredAtItsTurn(oracle, outcome)) return;
  if (hasLostState(oracle, outcome)) return;
  const known = processAnswer(oracle, history, outcome);
  if (known !== undefined) assert.equal(answerOfOutcome(outcome), known, `${outcome.invocation}: from its process`);
}

/**
 * The converse: a committed answer (applied, void, a reuse) is one the invocation could know by its delivery, from
 * what was delivered to it or from what its process could hold. A right guess is no answer.
 */
function checkKnown(oracle, outcome, history) {
  const committed = outcome.answer !== undefined || outcome.error?.code === 'CATALOG_REQUEST_REUSED';
  if (!committed) return;
  const own = knowableRecord(oracle, outcome);
  if (own !== undefined) return;
  const held = processAnswer(oracle, history, outcome, true);
  assert.ok(held !== undefined, `${outcome.invocation}: answered a record it could not know by its delivery`);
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

/** An unavailable store is one that left a read unanswered, or whose answers came too late for the work they served. */
function checkUnavailable(oracle, outcome) {
  if (outcome.error?.code !== 'STORE_UNAVAILABLE') return;
  const calls = oracle.callsOf(outcome.invocation, outcome.deliveredAt);
  const known = (call) => seenOutcome(call, outcome.deliveredAt);
  const unknown = calls.some((call) => ['ambiguous', 'unavailable', null].includes(known(call)));
  const isExcused = unknown || readinessRanOut(oracle, outcome);
  assert.ok(isExcused, `${outcome.invocation}: STORE_UNAVAILABLE after no unknown read`);
}

/**
 * The last work of a commit that gives an answer about time: busy comes from the reconciliation, or from a commit that
 * never ran; an unavailable store from readiness, since an unknown read after it ends in the reconciliation.
 */
const ANSWERED_FROM = { CATALOG_BUSY: [undefined, 'reconciliation'], STORE_UNAVAILABLE: ['readiness'] };

function checkAnsweredFrom(oracle, { invocation, startedAtMs, error }) {
  const works = ANSWERED_FROM[error?.code];
  if (startedAtMs === undefined || works === undefined) return;
  const last = oracle.phases.filter((phase) => phase.invocation === invocation).at(-1)?.name;
  assert.ok(works.includes(last), `${invocation}: ${error.code} from ${last ?? 'no work'}`);
}

/** The refusal codes a void reason gives a writer (refusals.ts). */
const REFUSALS = {
  'request-expired': ['CATALOG_REQUEST_EXPIRED'],
  'unknown-item': ['CATALOG_UNKNOWN_ITEM'],
  'item-changed': ['CATALOG_ITEM_CHANGED'],
  'item-trashed': ['CATALOG_ITEM_TRASHED'],
  'item-exists': ['CATALOG_ITEM_EXISTS'],
  'name-taken': ['CATALOG_NAME_TAKEN', 'CATALOG_NAME_IS_ALIAS'],
  'same-path': ['CATALOG_SAME_PATH'],
  'kind-differs': ['CATALOG_KIND_DIFFERS'],
  'same-state': ['CATALOG_SAME_STATE'],
};
const REFUSAL_CODES = new Set(Object.values(REFUSALS).flat());

/** The entry `request` would be after `last` (null before entry 1), in `last`'s epoch or `epoch`. */
function entryAfter(scope, last, request, epoch = last?.epoch) {
  const at = timeOfRequestId(request.id);
  return {
    schema: schemaOf(request.changes),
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
 * The log is one a run can leave: time never runs back from one look at the clock or one call to the next, and a call
 * sent by a look has the time of that look.
 */
function checkClock({ store, looks }) {
  const isInOrder = (times) => times.every((ms, n) => n === 0 || ms >= times[n - 1]);
  assert.ok(isInOrder(looks.map((look) => look.ms)), 'the looks at the clock run backwards');
  assert.ok(isInOrder(store.log.map((call) => call.invokedAtMs)), 'the calls run backwards');
  const byOrder = new Map(looks.map((look) => [`${look.invocation} ${look.after}`, look.ms]));
  for (const { invocation, hasLook, invokedAt, invokedAtMs, key } of store.log) {
    const look = byOrder.get(`${invocation} ${invokedAt - 1}`);
    assert.ok(!hasLook || look === invokedAtMs, `${invocation}: ${key} has another time than its look at the clock`);
  }
}

/**
 * The assertions of a healthy run, for every outcome of a commit (§3.4) and the history as a whole. `others` are the
 * delivered reads and statuses of the run, with their processes: what they authenticated is held by their process.
 */
export function checkHealthyRun(store, scope, outcomes, others = []) {
  const oracle = new Oracle(store, scope);
  const history = [...outcomes, ...others];
  oracle.history = history;
  for (const outcome of outcomes) {
    const found = outcome.error?.details?.found;
    assert.notEqual(outcome.error?.code, 'CATALOG_INTEGRITY', `${outcome.invocation}: ${found}`);
    checkPhases(oracle, outcome);
    checkEstablished(oracle, outcome, history);
    checkKnown(oracle, outcome, history);
    checkCommitted(oracle, outcome);
    checkSubmitted(oracle, outcome);
    checkUnavailable(oracle, outcome);
    checkRefusal(oracle, outcome);
    checkAnsweredFrom(oracle, outcome);
    checkCatchUps(oracle, outcome);
  }
  checkCreatesAboveTip(oracle);
  checkClock(oracle);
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
