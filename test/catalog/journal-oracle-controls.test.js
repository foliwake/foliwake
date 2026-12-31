// Negative controls of the history oracle (oracle.js): runs whose real answers it accepts, and the same runs with one
// answer changed to a wrong one, which it must reject. Each wrong answer is one a faulty engine could give: busy after
// the record was established (by a read, a successful root write, the reconciliation, or the process's memory), maybe
// when every own write was settled, a refusal of another reason (also on the empty state), a status or a read of
// another root or result, a pending entry at another sequence, uninitialized beside a root or with a root read that
// failed, and a reuse before the record existed. The process's memory counts what any of its operations authenticated
// (a commit of another request, a read, a status); an answer that expired in the queue is not held to it. A get that
// answered after the delivery justifies nothing, and requires nothing.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CatalogError, EPOCH_KEY, payloadOf } from '../../dist/catalog/index.js';
import { createPicture, request, writeCandidate } from './journal-helpers.js';
import { Oracle, checkHealthyRun, checkRead, checkStatus } from './oracle.js';
import { as, gate } from './fault-store.js';
import { QUICK, ROOT, Scenario, entryAt } from './scenario.js';

const T = { timeout: 30_000 };

/** The outcome of a scenario's commit, as the oracle takes it; `started`: its works are checked against `budgets`. */
function outcomeOf(scene, value, result, { process, started, budgets = QUICK } = {}) {
  const request = { id: value.id, payload: payloadOf(value.changes), changes: value.changes, by: value.by };
  const delivered = { answer: result.answer, error: result.error, deliveredAt: scene.store.mark() };
  return {
    invocation: result.name,
    process,
    request,
    startedAtMs: started,
    queuedByMs: result.queuedByMs,
    budgets,
    ...delivered,
  };
}

const forged = (outcome, code, details = {}) => ({
  ...outcome,
  answer: undefined,
  error: new CatalogError(code, 'forged', details),
});

/** A scene whose whole history goes through the logged store: the oracle sees every root and entry. */
async function loggedPicture() {
  const scene = new Scenario();
  const create = createPicture(scene.scope, 'scene/a');
  await scene.commit(scene.process(), request([create]), 'setup');
  scene.item = create.item;
  return scene;
}

/** Commits `value` through the logged store as `name`. */
const setup = (scene, value, name) => scene.commit(scene.process(), value, name);

const rejects = (scene, outcomes, problem) =>
  assert.throws(() => checkHealthyRun(scene.store, scene.scope, outcomes), problem);

test('busy after the invocation established its first record is rejected', T, async () => {
  const scene = await loggedPicture();
  const mine = scene.version(1);
  await setup(scene, mine, 'first');
  let reads = 0;
  const key = (value) => ROOT.test(value) && ++reads > 1;
  scene.fault({ op: 'get', key, fault: 'unavailable', times: Infinity, invocation: 'retry' });
  const real = outcomeOf(scene, mine, await scene.commit(scene.process(), mine, 'retry'));
  checkHealthyRun(scene.store, scene.scope, [real]);
  rejects(scene, [forged(real, 'CATALOG_BUSY', { submitted: false })], /established/);
});

test('maybe when every own write was settled by what the invocation read is rejected', T, async () => {
  const scene = await loggedPicture();
  const process = scene.process();
  await process.read();
  scene.fault(
    {
      op: 'putCreateOnly',
      key: entryAt(3),
      fault: 'ambiguous-before',
      invocation: 'A',
      onCall: async () => {
        await setup(scene, request([createPicture(scene.scope, 'scene/b3')]), 'B');
        await setup(scene, request([createPicture(scene.scope, 'scene/b4')]), 'B');
      },
    },
    { op: 'get', key: entryAt(4), fault: 'unavailable', times: Infinity, invocation: 'A' },
  );
  const mine = scene.version(1);
  const real = outcomeOf(scene, mine, await scene.commit(process, mine, 'A'));
  assert.equal(real.error?.details?.submitted, false);
  checkHealthyRun(scene.store, scene.scope, [real]);
  rejects(scene, [forged(real, 'CATALOG_BUSY', { submitted: 'maybe' })], /settled/);
});

test('a refusal of another reason than the reference gives at its root is rejected', T, async () => {
  const scene = await loggedPicture();
  await setup(scene, scene.version(1), 'first');
  const stale = scene.version(1, 5);
  const real = outcomeOf(scene, stale, await scene.commit(scene.process(), stale));
  assert.equal(real.error?.code, 'CATALOG_ITEM_CHANGED');
  checkHealthyRun(scene.store, scene.scope, [real]);
  rejects(scene, [forged(real, 'CATALOG_UNKNOWN_ITEM', { submitted: false })], /UNKNOWN_ITEM for item-changed/);
});

test('a reuse answered before any record of the id existed is rejected', T, async () => {
  const scene = await loggedPicture();
  const mine = scene.version(1);
  const real = outcomeOf(scene, mine, await scene.commit(scene.process(), mine));
  checkHealthyRun(scene.store, scene.scope, [real]);
  rejects(scene, [forged(real, 'CATALOG_REQUEST_REUSED')], /established|reused/);
});

/** A status of a request another writer's adoption committed: the real status is accepted, and `wrong` is not. */
async function adoptedStatus() {
  const scene = await loggedPicture();
  const stale = scene.version(1, 5);
  await writeCandidate(scene.store, scene.scope, stale.changes, { id: stale.id });
  await setup(scene, request([createPicture(scene.scope, 'scene/next')]), 'adopter');
  const logical = { id: stale.id, payload: payloadOf(stale.changes) };
  const asked = await scene.status(scene.process(), stale);
  assert.equal(asked.status.status, 'applied');
  const oracle = checkHealthyRun(scene.store, scene.scope, []);
  const check = (status) => checkStatus(oracle, { invocation: asked.name, request: logical, status });
  check(asked.status);
  return { asked, check };
}

test('a status of another result than its record is rejected', T, async () => {
  const { asked, check } = await adoptedStatus();
  assert.throws(() => check({ ...asked.status, status: 'void', reason: 'item-changed' }), /void of a/);
});

test('a status uninitialized beside the root its invocation read is rejected', T, async () => {
  const { check } = await adoptedStatus();
  assert.throws(() => check({ status: 'uninitialized', bootstrap: 'none' }), /the root a status names/);
});

test('busy after a root write that committed the request is rejected', T, async () => {
  const scene = await loggedPicture();
  const mine = scene.version(1);
  const real = outcomeOf(scene, mine, await scene.commit(scene.process(), mine, 'writer'));
  assert.deepEqual(real.answer, { result: 'applied', seq: 3 });
  checkHealthyRun(scene.store, scene.scope, [real]);
  rejects(scene, [forged(real, 'CATALOG_BUSY', { submitted: 'maybe' })], /established/);
});

test('busy from a process that already answered the request, with no store call, is rejected', T, async () => {
  const scene = await loggedPicture();
  const process = scene.process();
  const mine = scene.version(1);
  const first = outcomeOf(scene, mine, await scene.commit(process, mine, 'first'), { process: 'P' });
  const again = outcomeOf(scene, mine, await scene.commit(process, mine, 'again'), { process: 'P' });
  assert.equal(scene.calls('again').length, 0, 'answered from the process state');
  checkHealthyRun(scene.store, scene.scope, [first, again]);
  rejects(scene, [first, forged(again, 'CATALOG_BUSY', { submitted: false })], /from its process/);
});

test('busy after the reconciliation established the record is rejected', T, async () => {
  const scene = await loggedPicture();
  scene.fault({ op: 'putIfMatch', key: ROOT, fault: 'hang', landAfterMs: 50 });
  const mine = scene.version(1);
  const started = performance.now();
  const real = outcomeOf(scene, mine, await scene.commit(scene.process(), mine, 'late'), { started });
  assert.deepEqual(real.answer, { result: 'applied', seq: 3 });
  checkHealthyRun(scene.store, scene.scope, [real]);
  rejects(scene, [forged(real, 'CATALOG_BUSY', { submitted: 'maybe' })], /established/);
});

test('a refusal on the empty state of another reason than the reference gives is rejected', T, async () => {
  const scene = new Scenario();
  const unknown = { op: 'item.edit', item: 'as_0f6d4n9b5c1x7q2m8k3v', expect: { rev: 1 }, set: { title: 'x' } };
  const mine = request([unknown]);
  const real = outcomeOf(scene, mine, await scene.commit(scene.process(), mine, 'empty'));
  assert.equal(real.error?.code, 'CATALOG_UNKNOWN_ITEM');
  checkHealthyRun(scene.store, scene.scope, [real]);
  rejects(scene, [forged(real, 'CATALOG_ITEM_CHANGED', { submitted: false })], /ITEM_CHANGED for unknown-item/);
});

test('a read that names another root or state than its invocation read is rejected', T, async () => {
  const scene = await loggedPicture();
  const before = await as('reader', null, () => scene.process().read());
  await setup(scene, scene.version(1), 'later');
  const oracle = checkHealthyRun(scene.store, scene.scope, []);
  const delivered = { invocation: 'reader', deliveredAt: Infinity };
  checkRead(oracle, { ...delivered, read: before });
  const after = await scene.clean().read();
  assert.throws(() => checkRead(oracle, { ...delivered, read: after }), /the root a read names/);
  const wrongState = { ...before, state: after.state };
  assert.throws(() => checkRead(oracle, { ...delivered, read: wrongState }), /the state at its root/);
});

/** A pending status of a candidate at the tip: the real status is accepted. */
async function pendingStatus() {
  const scene = await loggedPicture();
  const mine = scene.version(1);
  const firstRoot = await scene.root();
  await writeCandidate(scene.store, scene.scope, mine.changes, { id: mine.id });
  const logical = { id: mine.id, payload: payloadOf(mine.changes) };
  const asked = await scene.status(scene.process(), mine);
  assert.deepEqual([asked.status.status, asked.status.seq], ['pending', 3]);
  const oracle = checkHealthyRun(scene.store, scene.scope, []);
  const check = (status) => checkStatus(oracle, { invocation: asked.name, request: logical, status });
  check(asked.status);
  return { scene, mine, logical, firstRoot, asked, check };
}

test('a status that names an earlier root than its invocation read is rejected', T, async () => {
  const { firstRoot, asked, check } = await pendingStatus();
  const olderRoot = { ...asked.status.root, generation: firstRoot.generation - 1 };
  assert.throws(() => check({ ...asked.status, root: olderRoot }), /the root a status names/);
});

test('a pending status at another sequence than the successor it read is rejected', T, async () => {
  const { asked, check } = await pendingStatus();
  assert.throws(() => check({ ...asked.status, seq: 4 }), /the pending sequence/);
});

test('uninitialized after a root read that failed is rejected', T, async () => {
  const { scene, logical } = await pendingStatus();
  scene.fault({ op: 'get', key: ROOT, fault: 'unavailable', invocation: 'blind' });
  await assert.rejects(as('blind', logical, () => scene.process().status(logical.id, logical.payload)));
  const blind = new Oracle(scene.store, scene.scope);
  const none = { status: 'uninitialized', bootstrap: 'none' };
  assert.throws(() => checkStatus(blind, { invocation: 'blind', request: logical, status: none }), /no root read/);
});

test('uninitialized with another bootstrap than its genesis read showed is rejected', T, async () => {
  const scene = new Scenario();
  const mine = request([createPicture(scene.scope, 'first/a')]);
  const asked = await scene.status(scene.process(), mine);
  assert.deepEqual(asked.status, { status: 'uninitialized', bootstrap: 'none' });
  const oracle = checkHealthyRun(scene.store, scene.scope, []);
  const logical = { id: mine.id, payload: payloadOf(mine.changes) };
  checkStatus(oracle, { invocation: asked.name, request: logical, status: asked.status });
  const wrong = { status: 'uninitialized', bootstrap: 'incomplete' };
  assert.throws(
    () => checkStatus(oracle, { invocation: asked.name, request: logical, status: wrong }),
    /the bootstrap it read/,
  );
});

/** A commit of `value` as invocation `name` of process `process`, stamped where it started and was delivered. */
async function processCommit(scene, catalog, value, name, process) {
  const startedAt = scene.store.mark();
  return { ...outcomeOf(scene, value, await scene.commit(catalog, value, name), { process }), startedAt };
}

/** A scene where `mine` was committed by another process: the record a process can learn without committing it. */
async function committedElsewhere() {
  const scene = await loggedPicture();
  const mine = scene.version(1);
  const elsewhere = outcomeOf(scene, mine, await setup(scene, mine, 'Q'), { process: 'Q' });
  return { scene, mine, elsewhere };
}

/** The same request committed again by process P after `learn`: answered from its memory, with no store call. */
async function againFromMemory(scene, mine, catalog) {
  const again = await processCommit(scene, catalog, mine, 'again', 'P');
  assert.deepEqual(again.answer, { result: 'applied', seq: 3 });
  assert.equal(scene.calls('again').length, 0, 'answered from the process state');
  return again;
}

test('busy from a process whose commit of another request authenticated the record is rejected', T, async () => {
  const { scene, mine, elsewhere } = await committedElsewhere();
  const catalog = scene.process();
  const other = await processCommit(scene, catalog, request([createPicture(scene.scope, 'scene/y')]), 'other', 'P');
  assert.equal(other.answer?.result, 'applied');
  const again = await againFromMemory(scene, mine, catalog);
  checkHealthyRun(scene.store, scene.scope, [elsewhere, other, again]);
  rejects(scene, [elsewhere, other, forged(again, 'CATALOG_BUSY', { submitted: false })], /from its process/);
});

test('busy from a process whose read authenticated the record is rejected', T, async () => {
  const { scene, mine, elsewhere } = await committedElsewhere();
  const catalog = scene.process();
  const startedAt = scene.store.mark();
  const read = await as('reader', null, () => catalog.read());
  const reader = { kind: 'read', invocation: 'reader', process: 'P', request: null, read, startedAt };
  reader.deliveredAt = scene.store.mark();
  const again = await againFromMemory(scene, mine, catalog);
  const check = (outcome) => checkHealthyRun(scene.store, scene.scope, [elsewhere, outcome], [reader]);
  check(again);
  assert.throws(() => check(forged(again, 'CATALOG_BUSY', { submitted: false })), /from its process/);
});

test('busy from a process whose status authenticated the record is rejected', T, async () => {
  const { scene, mine, elsewhere } = await committedElsewhere();
  const catalog = scene.process();
  const startedAt = scene.store.mark();
  const asked = await scene.status(catalog, mine);
  assert.equal(asked.status.status, 'applied');
  const logical = { id: mine.id, payload: payloadOf(mine.changes) };
  const status = { ...asked, kind: 'status', process: 'P', request: logical, invocation: asked.name, startedAt };
  status.deliveredAt = scene.store.mark();
  const again = await againFromMemory(scene, mine, catalog);
  const check = (outcome) => checkHealthyRun(scene.store, scene.scope, [elsewhere, outcome], [status]);
  check(again);
  assert.throws(() => check(forged(again, 'CATALOG_BUSY', { submitted: false })), /from its process/);
});

test('busy of a commit that expired in the queue behind an operation is accepted; alone it is not', T, async () => {
  const scene = await loggedPicture();
  const catalog = scene.process();
  const mine = scene.version(1);
  const first = await processCommit(scene, catalog, mine, 'first', 'P');
  const held = gate();
  scene.fault({ op: 'get', key: ROOT, fault: 'gate', gate: held.promise, invocation: 'holder' });
  const startedAt = scene.store.mark();
  const holding = as('holder', null, () => catalog.read());
  const expired = await processCommit(scene, catalog, mine, 'expired', 'P');
  held.open();
  const read = await holding;
  const holder = { kind: 'read', invocation: 'holder', process: 'P', request: null, read, startedAt };
  holder.deliveredAt = scene.store.mark();
  assert.equal(expired.error?.code, 'CATALOG_BUSY', 'it waited for its turn until its deadline');
  assert.equal(scene.calls('expired').length, 0, 'it never ran');
  checkHealthyRun(scene.store, scene.scope, [first, expired], [holder]);
  rejects(scene, [first, expired], /from its process/);
});

/** A root get of invocation `name` held at a gate: started, then the delivery is marked, then it answers. */
async function lateRootGet(scene, name, request = null) {
  const held = gate();
  scene.fault({ op: 'get', key: ROOT, fault: 'gate', gate: held.promise, invocation: name });
  const pending = as(name, request, () => scene.store.get(EPOCH_KEY));
  await new Promise((resolve) => setTimeout(resolve, 10));
  const deliveredAt = scene.store.mark();
  held.open();
  await pending;
  return deliveredAt;
}

test('a read justified only by a root get that answered after its delivery is rejected', T, async () => {
  const scene = await loggedPicture();
  const deliveredAt = await lateRootGet(scene, 'late');
  const read = await scene.clean().read();
  const oracle = checkHealthyRun(scene.store, scene.scope, []);
  assert.throws(() => checkRead(oracle, { invocation: 'late', read, deliveredAt }), /no root read answered/);
  checkRead(oracle, { invocation: 'late', read, deliveredAt: scene.store.mark() });
});

test('a status justified only by a root get that answered after its delivery is rejected', T, async () => {
  const scene = await loggedPicture();
  const mine = scene.version(1);
  await setup(scene, mine, 'writer');
  const logical = { id: mine.id, payload: payloadOf(mine.changes) };
  const deliveredAt = await lateRootGet(scene, 'late', logical);
  const { status } = await scene.status(scene.clean(), mine);
  assert.equal(status.status, 'applied');
  const oracle = checkHealthyRun(scene.store, scene.scope, []);
  const check = (at) => checkStatus(oracle, { invocation: 'late', request: logical, status, deliveredAt: at });
  assert.throws(() => check(deliveredAt), /no root read answered/);
  check(scene.store.mark());
});

test('a record read only after the delivery does not have to be the answer; read before, it does', T, async () => {
  const scene = await loggedPicture();
  const mine = scene.version(1);
  await setup(scene, mine, 'writer');
  const logical = { id: mine.id, payload: payloadOf(mine.changes), changes: mine.changes, by: mine.by };
  const held = gate();
  const key = (value) => ROOT.test(value) || entryAt(3).test(value);
  scene.fault({ op: 'get', key, fault: 'gate', gate: held.promise, invocation: 'late', times: 2 });
  const third = await scene.keyOf(3);
  const gets = as('late', logical, () => Promise.all([scene.store.get(EPOCH_KEY), scene.store.get(third)]));
  await new Promise((resolve) => setTimeout(resolve, 10));
  const error = new CatalogError('CATALOG_BUSY', 'unanswered', { submitted: false });
  const busy = { invocation: 'late', request: logical, error };
  const before = { ...busy, deliveredAt: scene.store.mark() };
  held.open();
  await gets;
  checkHealthyRun(scene.store, scene.scope, [before]);
  rejects(scene, [{ ...busy, deliveredAt: scene.store.mark() }], /established/);
});

/** An operation of process P as the oracle's history takes it: a read or a status, delivered or failed. */
async function observing(scene, kind, invocation, request, run) {
  const op = { kind, invocation, process: 'P', request, startedAt: scene.store.mark() };
  try {
    op[kind] = await as(invocation, request, run);
  } catch (error) {
    op.error = error;
  }
  op.deliveredAt = scene.store.mark();
  return op;
}

test('busy from a commit that took the queue after a read authenticated the record is rejected', T, async () => {
  const { scene, mine, elsewhere } = await committedElsewhere();
  const catalog = scene.process();
  const held = gate();
  scene.fault({ op: 'get', key: ROOT, fault: 'gate', gate: held.promise, invocation: 'holder' });
  const holding = observing(scene, 'read', 'holder', null, () => catalog.read());
  await new Promise((resolve) => setTimeout(resolve, 10));
  const queued = processCommit(scene, catalog, mine, 'queued', 'P');
  await new Promise((resolve) => setTimeout(resolve, 10));
  held.open();
  const holder = await holding;
  const commit = await queued;
  assert.deepEqual(commit.answer, { result: 'applied', seq: 3 });
  assert.equal(scene.calls('queued').length, 0, 'answered from what the read applied');
  const check = (outcome) => checkHealthyRun(scene.store, scene.scope, [elsewhere, outcome], [holder]);
  check(commit);
  assert.throws(() => check(forged(commit, 'CATALOG_BUSY', { submitted: false })), /from its process/);
});

test('busy from a process whose failed status had authenticated the record is rejected', T, async () => {
  const { scene, mine, elsewhere } = await committedElsewhere();
  const catalog = scene.process();
  const other = request([createPicture(scene.scope, 'scene/y')]);
  const asked = { id: other.id, payload: payloadOf(other.changes) };
  scene.fault({ op: 'get', key: entryAt(4), fault: 'unavailable', times: Infinity, invocation: 'failing' });
  const status = await observing(scene, 'status', 'failing', asked, () => catalog.status(asked.id, asked.payload));
  assert.equal(status.error?.code, 'STORE_UNAVAILABLE', 'the successor read failed');
  const again = await againFromMemory(scene, mine, catalog);
  const check = (outcome) => checkHealthyRun(scene.store, scene.scope, [elsewhere, outcome], [status]);
  check(again);
  assert.throws(() => check(forged(again, 'CATALOG_BUSY', { submitted: false })), /from its process/);
});

test('a cold commit whose genesis read never answered knew nothing; with genesis it established it', T, async () => {
  const { scene, mine, elsewhere } = await committedElsewhere();
  scene.fault({ op: 'get', key: /genesis\.json$/, fault: 'hang', invocation: 'cold' });
  const started = performance.now();
  const cold = outcomeOf(scene, mine, await scene.commit(scene.process(), mine, 'cold'), { started });
  assert.equal(cold.error?.code, 'STORE_UNAVAILABLE', 'readiness ran out of time at genesis');
  checkHealthyRun(scene.store, scene.scope, [elsewhere, cold]);
  const applied = { ...cold, error: undefined, answer: { result: 'applied', seq: 3 } };
  rejects(scene, [elsewhere, applied], /could not know/);
  const warm = outcomeOf(scene, mine, await scene.commit(scene.process(), mine, 'genesis'));
  assert.deepEqual(warm.answer, { result: 'applied', seq: 3 });
  rejects(scene, [elsewhere, forged(warm, 'CATALOG_BUSY', { submitted: false })], /established/);
});

/** A run whose store says that every work of `invocation` ended at `endsAtMs`. */
const endingAt = (store, invocation, endsAtMs) => ({
  ...store,
  phases: store.phases.map((phase) => (phase.invocation === invocation ? { ...phase, endsAtMs } : phase)),
});

test(
  'a read ended past the deadline of its work, or just before it, taught nothing; well before it, it did',
  T,
  async () => {
    const { scene, mine, elsewhere } = await committedElsewhere();
    const real = outcomeOf(scene, mine, await scene.commit(scene.process(), mine, 'late'));
    assert.deepEqual(real.answer, { result: 'applied', seq: 3 });
    const last = Math.max(...scene.calls('late').map((call) => call.doneAtMs));
    const busy = forged(real, 'CATALOG_BUSY', { submitted: false });
    const check = (ms) => checkHealthyRun(endingAt(scene.store, 'late', last + ms), scene.scope, [elsewhere, busy]);
    for (const ms of [-1, 20]) check(ms);
    assert.throws(() => check(200), /established/);
  },
);

/**
 * A commit that loses its one round to a writer that adopted its candidate and went on, `lostAtMs` after it began, and
 * reconciles at once: the entries it catches up with are delivered `readForMs` later.
 */
async function earlyReconciliation({ lostAtMs, readForMs }) {
  const scene = await loggedPicture();
  const budgets = { ...QUICK, lostRounds: 1 };
  const process = scene.process(budgets);
  await process.read();
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const lose = async () => {
    await setup(scene, request([createPicture(scene.scope, 'scene/adopter')]), 'adopter');
    await pause(lostAtMs);
  };
  scene.fault({ op: 'putIfMatch', key: ROOT, invocation: 'early', onCall: lose });
  for (const seq of [3, 4]) {
    scene.fault({ op: 'get', key: entryAt(seq), invocation: 'early', onCall: () => pause(readForMs) });
  }
  const mine = scene.version(1);
  const started = performance.now();
  const result = await scene.commit(process, mine, 'early');
  return { scene, real: outcomeOf(scene, mine, result, { started, budgets }), started };
}

test(
  'busy after an early reconciliation established the record past the ordinary deadline is rejected',
  T,
  async () => {
    const { scene, real, started } = await earlyReconciliation({ lostAtMs: 780, readForMs: 130 });
    assert.deepEqual(real.answer, { result: 'applied', seq: 3 });
    const reads = scene.calls('early').filter((call) => entryAt(3).test(call.key) && call.op === 'get');
    assert.ok(reads.at(-1).doneAtMs > started + QUICK.commitMs - QUICK.reserveMs, 'read after the ordinary deadline');
    checkHealthyRun(scene.store, scene.scope, [real]);
    rejects(scene, [forged(real, 'CATALOG_BUSY', { submitted: 'maybe' })], /established/);
  },
);

test(
  'a reconciliation begun without a lost round or the deadline, or given another deadline, is rejected',
  T,
  async () => {
    const { scene, real } = await earlyReconciliation({ lostAtMs: 0, readForMs: 0 });
    checkHealthyRun(scene.store, scene.scope, [real]);
    rejects(scene, [{ ...real, budgets: { ...real.budgets, lostRounds: 2 } }], /reconciled early, after 1 lost/);
    const [work] = scene.store.phases.filter(({ name }) => name === 'reconciliation');
    work.endsAtMs += 100;
    rejects(scene, [real], /another deadline than its reserve/);
  },
);

test('ordinary work after a slow readiness has its deadline moved by the time readiness took', T, async () => {
  const { scene, mine, elsewhere } = await committedElsewhere();
  const wait = () => new Promise((resolve) => setTimeout(resolve, 400));
  scene.fault({ op: 'get', key: /genesis\.json$/, invocation: 'cold', onCall: wait });
  const next = request([createPicture(scene.scope, 'scene/after')]);
  const started = performance.now();
  const real = outcomeOf(scene, next, await scene.commit(scene.process(), next, 'cold'), { started });
  assert.equal(real.answer?.result, 'applied');
  const ordinary = scene.store.phases.find(({ name, invocation }) => name === 'ordinary' && invocation === 'cold');
  assert.ok(ordinary.endsAtMs - started > QUICK.commitMs - QUICK.reserveMs + 390, 'the deadline moved');
  checkHealthyRun(scene.store, scene.scope, [elsewhere, real]);
  ordinary.endsAtMs += 100;
  rejects(scene, [elsewhere, real], /ends after its budget/);
  ordinary.endsAtMs -= 200;
  rejects(scene, [elsewhere, real], /ends before its budget and the time of readiness/);
  assert.notEqual(mine.id, next.id);
});

/** The scene's run with the reported works of `invocation` changed by `edit`, which gets a copy of them. */
function reporting(scene, invocation, edit) {
  const isMine = (phase) => phase.invocation === invocation;
  const mine = scene.store.phases.filter(isMine).map((phase) => ({ ...phase }));
  const phases = [...scene.store.phases.filter((phase) => !isMine(phase)), ...edit(mine)];
  return { ...scene.store, phases };
}
const without = (name) => (works) => works.filter((work) => work.name !== name);

/**
 * A commit whose root write is given up at the ordinary deadline and lands late: it reconciles after it. The event loop
 * is kept busy over the deadline, so its timer fires clearly late; a run where it did not is made again.
 */
async function lateReconciliation() {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const ran = await writeGivenUp();
    const { phases } = ran.scene.store;
    const [ordinary, last] = ['ordinary', 'reconciliation'].map((name) =>
      phases.findLast((phase) => phase.name === name && phase.invocation === 'run'),
    );
    if (last?.atMs > ordinary.endsAtMs + 1) return ran;
  }
  return assert.fail('no run reconciled clearly after its deadline');
}

/** Keeps the event loop busy from just before the ordinary deadline of work begun at `started` until after it. */
function busyOverDeadline(started) {
  const deadline = started + QUICK.commitMs - QUICK.reserveMs;
  const spin = () => {
    while (performance.now() < deadline + 8);
  };
  setTimeout(spin, deadline - 10 - performance.now());
}

async function writeGivenUp() {
  const scene = await loggedPicture();
  const process = scene.process();
  await process.read();
  scene.fault({ op: 'putIfMatch', key: ROOT, invocation: 'run', fault: 'hang', landAfterMs: 20 });
  const mine = scene.version(1);
  const started = performance.now();
  busyOverDeadline(started);
  return { scene, real: outcomeOf(scene, mine, await scene.commit(process, mine, 'run'), { started }) };
}

/** A commit of a process without a state, whose replay takes `ms`; with `isFounding`, of a store without a journal. */
async function slowReadiness({ ms = 60, isFounding = false } = {}) {
  const scene = isFounding ? new Scenario() : await loggedPicture();
  const wait = () => new Promise((resolve) => setTimeout(resolve, ms));
  scene.fault({ op: 'get', key: ROOT, invocation: 'run', onCall: wait });
  const mine = request([createPicture(scene.scope, 'scene/run')]);
  const started = performance.now();
  return { scene, real: outcomeOf(scene, mine, await scene.commit(scene.process(), mine, 'run'), { started }) };
}

const lostRound = async () => {
  const { scene, real } = await earlyReconciliation({ lostAtMs: 0, readForMs: 0 });
  return { scene, real };
};

/** Ordinary work said to begin where readiness did, with the deadline it would have without one. */
const readinessAsOrdinary = ([readiness, ordinary, ...rest]) => {
  const endsAtMs = readiness.atMs + QUICK.commitMs - QUICK.reserveMs;
  return [{ ...ordinary, at: readiness.at, atMs: readiness.atMs, endsAtMs }, ...rest];
};
const shortened = (name, ms) => (works) =>
  works.map((work) => (work.name === name ? { ...work, endsAtMs: work.endsAtMs - ms } : work));

/** Reports an engine could give of a real run, each leaving a work out or naming an earlier deadline. */
const FALSE_REPORTS = [
  ['no reconciliation after the last round it may lose', lostRound, without('reconciliation'), /no reconciliation/],
  [
    'no reconciliation after a write given up at the deadline',
    lateReconciliation,
    without('reconciliation'),
    /sent after/,
  ],
  ['no readiness before a cold replay', slowReadiness, without('readiness'), /belongs to no reported work/],
  ['a cold replay as ordinary work', slowReadiness, readinessAsOrdinary, /reports no readiness/],
  [
    'the first look at an empty store as ordinary work',
    () => slowReadiness({ isFounding: true }),
    readinessAsOrdinary,
    /reports no readiness/,
  ],
  ['a round as readiness', slowReadiness, without('ordinary'), /reported as readiness/],
  ['no work at all', slowReadiness, () => [], /belongs to no reported work/],
  ['an ordinary deadline without the time of readiness', slowReadiness, shortened('ordinary', 60), /ends before/],
  ['a shorter readiness', slowReadiness, shortened('readiness', 50), /another budget/],
  ['a shorter reconciliation', lateReconciliation, shortened('reconciliation', 50), /another deadline/],
];

for (const [name, runOf, edit, problem] of FALSE_REPORTS) {
  test(`a report of ${name} is rejected, whatever the answer`, T, async () => {
    const { scene, real } = await runOf();
    assert.equal(real.answer?.result, 'applied');
    checkHealthyRun(scene.store, scene.scope, [real]);
    const told = reporting(scene, real.invocation, edit);
    for (const outcome of [real, forged(real, 'CATALOG_BUSY', { submitted: 'maybe' })]) {
      assert.throws(() => checkHealthyRun(told, scene.scope, [outcome]), problem);
    }
  });
}

/** A warm commit whose root write and the read that confirms it both lose their replies (`confirmation` fault). */
async function confirmationLost(scene, confirmation) {
  const process = scene.process();
  await process.read();
  let writes = 0;
  const afterWrite = (key) => ROOT.test(key) && writes > 0;
  scene.fault(
    { op: 'putIfMatch', key: ROOT, fault: 'ambiguous-after', invocation: 'z', onCall: () => (writes += 1) },
    ...(confirmation ? [{ op: 'get', key: afterWrite, fault: confirmation, invocation: 'z' }] : []),
    { op: 'get', key: afterWrite, fault: 'unavailable', times: confirmation ? Infinity : 0, invocation: 'z' },
  );
  const mine = scene.version(1);
  return outcomeOf(scene, mine, await scene.commit(process, mine, 'z'));
}

test('bytes a failed get retrieved confirm no root write; a delivered confirmation does', T, async () => {
  const lost = await loggedPicture();
  const busy = await confirmationLost(lost, 'ambiguous-after');
  assert.equal(busy.error?.code, 'CATALOG_BUSY');
  assert.equal(busy.error.details.submitted, 'maybe');
  checkHealthyRun(lost.store, lost.scope, [busy]);
  const confirmed = await loggedPicture();
  const applied = await confirmationLost(confirmed, null);
  assert.deepEqual(applied.answer, { result: 'applied', seq: 3 });
  rejects(confirmed, [forged(applied, 'CATALOG_BUSY', { submitted: 'maybe' })], /established/);
});

test('a committed answer delivered before the invocation observed anything is rejected', T, async () => {
  const { scene, mine, elsewhere } = await committedElsewhere();
  const held = gate();
  scene.fault({ op: 'get', key: ROOT, fault: 'gate', gate: held.promise, invocation: 'early' });
  const running = scene.commit(scene.process(), mine, 'early');
  await new Promise((resolve) => setTimeout(resolve, 10));
  const early = scene.store.mark();
  held.open();
  const real = outcomeOf(scene, mine, await running);
  assert.deepEqual(real.answer, { result: 'applied', seq: 3 });
  checkHealthyRun(scene.store, scene.scope, [elsewhere, real]);
  rejects(scene, [elsewhere, { ...real, deliveredAt: early }], /could not know/);
});

test('a cold commit whose opening read failed knew nothing: a committed answer from it is rejected', T, async () => {
  const { scene, mine, elsewhere } = await committedElsewhere();
  scene.fault({ op: 'get', key: entryAt(1), fault: 'unavailable', times: Infinity, invocation: 'blind' });
  const blind = outcomeOf(scene, mine, await scene.commit(scene.process(), mine, 'blind'));
  assert.equal(blind.error?.code, 'STORE_UNAVAILABLE', 'readiness could not read the opening');
  checkHealthyRun(scene.store, scene.scope, [elsewhere, blind]);
  const applied = { ...blind, error: undefined, answer: { result: 'applied', seq: 3 } };
  rejects(scene, [elsewhere, applied], /could not know/);
});

test('a cold commit delivered before it asked for genesis, never checked by its process, knew nothing', T, async () => {
  const { scene, mine, elsewhere } = await committedElsewhere();
  scene.fault({ op: 'get', key: /genesis\.json$/, fault: 'unavailable', times: Infinity, invocation: 'fresh' });
  const real = outcomeOf(scene, mine, await scene.commit(scene.process(), mine, 'fresh'));
  assert.equal(real.error?.code, 'STORE_UNAVAILABLE', 'readiness could not read genesis');
  checkHealthyRun(scene.store, scene.scope, [elsewhere, real]);
  const genesis = scene.calls('fresh').find((call) => call.op === 'get' && /genesis\.json$/.test(call.key));
  const early = { ...real, error: undefined, answer: { result: 'applied', seq: 3 }, deliveredAt: genesis.invokedAt };
  rejects(scene, [elsewhere, early], /could not know/);
});
