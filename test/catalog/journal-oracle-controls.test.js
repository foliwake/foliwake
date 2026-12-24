// Negative controls of the history oracle (oracle.js): runs whose real answers it accepts, and the same runs with one
// answer changed to a wrong one, which it must reject. Each wrong answer is one a faulty engine could give: busy after
// the record was established (by a read, a successful root write, the reconciliation, or the process's memory), maybe
// when every own write was settled, a refusal of another reason (also on the empty state), a status or a read of
// another root or result, a pending entry at another sequence, uninitialized beside a root or with a root read that
// failed, and a reuse before the record existed.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CatalogError, payloadOf } from '../../dist/catalog/index.js';
import { createPicture, request, writeCandidate } from './journal-helpers.js';
import { Oracle, checkHealthyRun, checkRead, checkStatus } from './oracle.js';
import { as } from './fault-store.js';
import { QUICK, ROOT, Scenario, entryAt } from './scenario.js';

const T = { timeout: 30_000 };

/** The outcome of a scenario's commit, as the oracle takes it; `started` gives its deadlines (QUICK budgets). */
function outcomeOf(scene, value, result, { process, started } = {}) {
  const request = { id: value.id, payload: payloadOf(value.changes), changes: value.changes, by: value.by };
  const deadlines =
    started === undefined
      ? {}
      : { ordinaryAtMs: started + QUICK.commitMs - QUICK.reserveMs - 50, absoluteAtMs: started + QUICK.commitMs - 50 };
  const delivered = { answer: result.answer, error: result.error, deliveredAt: scene.store.mark() };
  return { invocation: result.name, process, request, ...deadlines, ...delivered };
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

test('statuses: another result, and uninitialized beside a root, are rejected', T, async () => {
  const scene = await loggedPicture();
  const stale = scene.version(1, 5);
  await writeCandidate(scene.store, scene.scope, stale.changes, { id: stale.id });
  await setup(scene, request([createPicture(scene.scope, 'scene/next')]), 'adopter');
  const logical = { id: stale.id, payload: payloadOf(stale.changes) };
  const asked = await scene.status(scene.process(), stale);
  assert.equal(asked.status.status, 'applied');
  const oracle = checkHealthyRun(scene.store, scene.scope, []);
  checkStatus(oracle, { invocation: asked.name, request: logical, status: asked.status });
  const wrong = { ...asked.status, status: 'void', reason: 'item-changed' };
  assert.throws(() => checkStatus(oracle, { invocation: asked.name, request: logical, status: wrong }), /void of a/);
  const none = { status: 'uninitialized', bootstrap: 'none' };
  assert.throws(
    () => checkStatus(oracle, { invocation: asked.name, request: logical, status: none }),
    /the root a status names/,
  );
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

test('statuses: an earlier root, a wrong pending sequence, uninitialized after a failed root read', T, async () => {
  const scene = await loggedPicture();
  const mine = scene.version(1);
  const firstRoot = await scene.root();
  await writeCandidate(scene.store, scene.scope, mine.changes, { id: mine.id });
  const logical = { id: mine.id, payload: payloadOf(mine.changes) };
  const asked = await scene.status(scene.process(), mine);
  assert.deepEqual([asked.status.status, asked.status.seq], ['pending', 3]);
  const oracle = checkHealthyRun(scene.store, scene.scope, []);
  const check = (status, invocation = asked.name) => checkStatus(oracle, { invocation, request: logical, status });
  check(asked.status);
  const olderRoot = { ...asked.status.root, generation: firstRoot.generation - 1 };
  assert.throws(() => check({ ...asked.status, root: olderRoot }), /the root a status names/);
  assert.throws(() => check({ ...asked.status, seq: 4 }), /the pending sequence/);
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
