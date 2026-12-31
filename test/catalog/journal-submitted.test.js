// What a commit says it may itself have submitted (docs/contracts/media-catalog.md §3.4): create attempts and root
// writes of the caller's request are counted from just before they are sent, and only what proves they applied
// nothing removes them. Each case ends in a failure, so the answer is `submitted`; then deadlines and their bounds.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { canonicalBytes } from '@foliwake/versioned-repository/canonical';

import { gate } from './fault-store.js';
import { createPicture, request, writeCandidate } from './journal-helpers.js';
import { GENESIS, QUICK, ROOT, Scenario, assertError, entryAt } from './scenario.js';

const T = { timeout: 30_000 };

/** Every get unavailable once the rule at `index` was taken: the commit cannot read again until its deadline. */
const readsFailAfter = (scene, index) => ({
  op: 'get',
  key: () => (scene.rules[index].taken ?? 0) >= 1,
  fault: 'unavailable',
  times: Infinity,
});

/** A scene with a picture and a process that has read it, so no readiness read stands in the way. */
async function warm() {
  const scene = new Scenario();
  await scene.withPicture();
  const process = scene.process();
  await process.read();
  return { scene, process };
}

/** The bytes the process will write as its candidate of `value` at entry 3. */
function candidateBytes(scene, value, by = value.by) {
  return async () => {
    const entry = await writeCandidate(scene.base, scene.scope, value.changes, { id: value.id, by });
    return canonicalBytes(entry);
  };
}

test('the first create answers exists with equal bytes; every later read unavailable: submitted false', T, async () => {
  const { scene, process } = await warm();
  const mine = scene.version(1);
  scene.fault({ op: 'putCreateOnly', key: entryAt(3), onCall: candidateBytes(scene, mine) }, readsFailAfter(scene, 0));
  assertError(await scene.commit(process, mine), 'CATALOG_BUSY', false);
});

test('the first create answers exists with other bytes; the read fails: submitted false', T, async () => {
  const { scene, process } = await warm();
  const other = request([createPicture(scene.scope, 'scene/other')]);
  scene.fault({ op: 'putCreateOnly', key: entryAt(3), onCall: candidateBytes(scene, other) }, readsFailAfter(scene, 0));
  assertError(await scene.commit(process, scene.version(1)), 'CATALOG_BUSY', false);
});

test('an ambiguous create, then a resend that answers exists: submitted maybe (the first stays)', T, async () => {
  const { scene, process } = await warm();
  scene.fault(
    { op: 'putCreateOnly', key: entryAt(3), fault: 'ambiguous-before' },
    { op: 'get', key: entryAt(3), fault: 'answer', result: { status: 'missing' } },
    { op: 'putCreateOnly', key: entryAt(3), fault: 'answer', result: { status: 'exists' } },
    readsFailAfter(scene, 2),
  );
  assertError(await scene.commit(process, scene.version(1)), 'CATALOG_BUSY', 'maybe');
});

test('our own candidate adopted with equal bytes; an ambiguous root write; failing reads: maybe', T, async () => {
  const { scene, process } = await warm();
  const mine = scene.version(1);
  scene.fault(
    { op: 'putCreateOnly', key: entryAt(3), onCall: candidateBytes(scene, mine) },
    { op: 'putIfMatch', key: ROOT, fault: 'ambiguous-before' },
    readsFailAfter(scene, 1),
  );
  assertError(await scene.commit(process, mine), 'CATALOG_BUSY', 'maybe');
});

test('a matching candidate of another principal; the root write unavailable; failing reads: false', T, async () => {
  const { scene, process } = await warm();
  const mine = scene.version(1);
  scene.fault(
    { op: 'putCreateOnly', key: entryAt(3), onCall: candidateBytes(scene, mine, 'acct_another000000000') },
    { op: 'putIfMatch', key: ROOT, fault: 'unavailable' },
    readsFailAfter(scene, 1),
  );
  assertError(await scene.commit(process, mine), 'CATALOG_BUSY', false);
});

test('a matching candidate adopted; the root write precondition failed; later rounds fail: false', T, async () => {
  const { scene, process } = await warm();
  const mine = scene.version(1);
  scene.fault(
    { op: 'putCreateOnly', key: entryAt(3), onCall: candidateBytes(scene, mine, 'acct_another000000000') },
    { op: 'putIfMatch', key: ROOT, fault: 'answer', result: { status: 'precondition_failed' } },
    readsFailAfter(scene, 1),
  );
  assertError(await scene.commit(process, mine), 'CATALOG_BUSY', false);
});

test('a bootstrap create abandoned at the deadline; reconciliation fails: submitted false', T, async () => {
  const scene = new Scenario();
  scene.fault({ op: 'putCreateOnly', key: GENESIS, fault: 'hang', landAfterMs: 1_500 }, readsFailAfter(scene, 0));
  assertError(await scene.commit(scene.process(), request([createPicture(scene.scope, 'a')])), 'CATALOG_BUSY', false);
});

test('a root write adopting an unrelated candidate abandoned at the deadline: submitted false', T, async () => {
  const { scene, process } = await warm();
  await writeCandidate(scene.base, scene.scope, [createPicture(scene.scope, 'scene/other')]);
  scene.fault({ op: 'putIfMatch', key: ROOT, fault: 'hang' }, readsFailAfter(scene, 0));
  assertError(await scene.commit(process, scene.version(1)), 'CATALOG_BUSY', false);
});

test(
  'a root this call proposed, read as its deadline passes, is its answer though every later read fails',
  T,
  async () => {
    const { scene, process } = await warm();
    const mine = scene.version(1);
    const standStill = () => scene.store.standStill(QUICK.commitMs - QUICK.reserveMs);
    const written = () => scene.rules[0].taken === 1;
    scene.fault(
      // Another call with the same request adopts the candidate and commits it: the very root this call proposed.
      { op: 'putIfMatch', key: ROOT, invocation: 'A', fault: 'unavailable', onCall: () => scene.clean().commit(mine) },
      { op: 'get', key: (key) => ROOT.test(key) && written(), invocation: 'A', afterApply: standStill },
      { op: 'get', key: (key) => ROOT.test(key) && written(), invocation: 'A', fault: 'unavailable', times: Infinity },
    );
    const outcome = await scene.commit(process, mine, 'A');
    assert.equal(scene.rules[1].taken, 1, 'the proposed root was read back once');
    assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 }, outcome.error?.code);
  },
);

test('the retry bound of a root read exhausted: the round starts again, not counted as a lost round', T, async () => {
  const { scene } = await warm();
  const process = scene.process({ ...QUICK, lostRounds: 1 });
  await process.read();
  scene.fault({ op: 'get', key: ROOT, fault: 'unavailable', times: 4 });
  const outcome = await scene.commit(process, scene.version(1));
  assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 }, 'a lost round would have reconciled at once');
});

test('an ordinary read whose required entry read is unknown: STORE_UNAVAILABLE, nothing retried', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  scene.fault({ op: 'get', key: entryAt(2), fault: 'unavailable' });
  await assert.rejects(scene.process().read(), (error) => error.code === 'STORE_UNAVAILABLE');
  const reads = scene.calls().filter((call) => entryAt(2).test(call.key));
  assert.equal(reads.length, 1, 'no retry round and no reconciliation');
  const roots = scene.calls().filter((call) => ROOT.test(call.key));
  assert.equal(roots.length, 1);
});

test('the lost-round bound reconciles at once, and the reconciliation ends within its reserve', T, async () => {
  const { scene } = await warm();
  const budgets = { ...QUICK, commitMs: 3_000, reserveMs: 300, lostRounds: 5 };
  const process = scene.process(budgets);
  await process.read();
  scene.fault({
    op: 'putIfMatch',
    key: ROOT,
    fault: 'answer',
    result: { status: 'precondition_failed' },
    times: Infinity,
  });
  const started = Date.now();
  const outcome = await scene.commit(process, scene.version(1));
  const took = Date.now() - started;
  assertError(outcome, 'CATALOG_BUSY', 'maybe');
  assert.equal(outcome.error.details.pending, 3, 'its created candidate waits at the tip');
  assert.equal(scene.rules[0].taken, 5, 'five lost rounds');
  assert.ok(took < budgets.commitMs - budgets.reserveMs, `${took} ms: reconciled long before the ordinary deadline`);
});

test('the reconciliation of a commit ends by the absolute deadline, a read in it hanging', T, async () => {
  const { scene, process } = await warm();
  scene.fault(
    { op: 'putIfMatch', key: ROOT, fault: 'hang' },
    { op: 'get', key: () => scene.rules[0].taken === 1, fault: 'hang', times: Infinity },
  );
  const started = Date.now();
  assertError(await scene.commit(process, scene.version(1)), 'CATALOG_BUSY', 'maybe');
  const took = Date.now() - started;
  assert.ok(took >= QUICK.commitMs - 50 && took < QUICK.commitMs + 400, `${took} ms`);
});

/** A gate that opens shortly before the ordinary deadline of a commit started now. */
function justBeforeDeadline() {
  const held = gate();
  setTimeout(held.open, QUICK.commitMs - QUICK.reserveMs - 80);
  return held.promise;
}

test('at the deadline, a record just established, unsupported or evidence just seen keep their answer', T, async () => {
  const exists = { op: 'putCreateOnly', key: entryAt(3), fault: 'answer', result: { status: 'exists' } };
  const cases = [
    [[{ op: 'putIfMatch', key: ROOT, fault: 'gate' }], null],
    [[{ op: 'putCreateOnly', key: entryAt(3), fault: 'unsupported-after' }], 'STORE_UNSUPPORTED'],
    [[exists, { op: 'get', key: entryAt(3), fault: 'damaged', body: '{"x":1}' }], 'CATALOG_INTEGRITY'],
  ];
  for (const [rules, code] of cases) {
    const { scene, process } = await warm();
    rules.at(-1).gate = justBeforeDeadline();
    scene.fault(...rules);
    const outcome = await scene.commit(process, scene.version(1));
    if (code === null) assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 });
    else assertError(outcome, code);
  }
});

test(
  'replay that runs past its deadline stops: the read answers STORE_UNAVAILABLE, and keeps no state',
  T,
  async () => {
    const scene = new Scenario();
    await scene.withPicture();
    let offset = 0;
    const clock = { now: () => performance.now() + offset };
    scene.fault({ op: 'get', key: GENESIS, onCall: () => (offset += 10 * 60_000) });
    const process = scene.process(QUICK, { clock });
    await assert.rejects(process.read(), (error) => error.code === 'STORE_UNAVAILABLE');
    offset = 0;
    assert.equal((await process.read()).state.seq, 2, 'read again from entry 1');
  },
);
