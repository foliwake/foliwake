// Negative controls of the history oracle (oracle.js): runs whose real answers it accepts, and the same runs with one
// answer changed to a wrong one, which it must reject. Each wrong answer is one a faulty engine could give: busy after
// the record was established, maybe when every own write was settled, a refusal of another reason, a status of another
// result, uninitialized beside a root, and a reuse before the record existed.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CatalogError, payloadOf } from '../../dist/catalog/index.js';
import { createPicture, request, writeCandidate } from './journal-helpers.js';
import { checkHealthyRun, checkStatus } from './oracle.js';
import { ROOT, Scenario, entryAt } from './scenario.js';

const T = { timeout: 30_000 };

/** The outcome of a scenario's commit, as the oracle takes it. */
function outcomeOf(scene, value, result) {
  const request = { id: value.id, payload: payloadOf(value.changes), changes: value.changes, by: value.by };
  return {
    invocation: result.name,
    request,
    answer: result.answer,
    error: result.error,
    deliveredAt: scene.store.mark(),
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
  assert.throws(() => checkStatus(oracle, { invocation: asked.name, request: logical, status: none }), /a root/);
});
