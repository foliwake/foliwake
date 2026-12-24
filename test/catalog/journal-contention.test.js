// Contention without fairness (docs/contracts/media-catalog.md §3.4): a writer that loses every round to another one
// exhausts its budget and answers CATALOG_BUSY with exact facts of what it may have done; once the contention ends,
// the same request sent again with its id is applied once. Busy answers are counted and printed.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createPicture, request } from './journal-helpers.js';
import { QUICK, ROOT, Scenario, assertError, entryAt } from './scenario.js';

const T = { timeout: 60_000 };
const CONTENDED = { ...QUICK, commitMs: 3_000, lostRounds: 5 };

/** Sends `value` until it is answered other than busy; the answers on the way. */
async function untilAnswered(scene, process, value) {
  const busy = [];
  for (;;) {
    const outcome = await scene.commit(process, value);
    if (outcome.error?.code !== 'CATALOG_BUSY') return { outcome, busy };
    busy.push(outcome.error.details);
  }
}

test('a writer beaten to every next entry: busy, submitted false, nothing pending; then applied once', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const other = scene.clean();
  let beaten = 0;
  const contention = {
    op: 'putCreateOnly',
    key: () => true,
    invocation: 'contended',
    times: Infinity,
    onCall: async () => {
      beaten += 1;
      await other.commit(request([createPicture(scene.scope, `other/${beaten}`, beaten)]));
    },
  };
  scene.fault(contention);
  const mine = scene.version(1);
  const process = scene.process(CONTENDED);
  const lost = await scene.commit(process, mine, 'contended');
  assertError(lost, 'CATALOG_BUSY', false);
  assert.equal(lost.error.details.pending, undefined, 'no candidate of its own waits');
  assert.ok(beaten >= CONTENDED.lostRounds, `${beaten} rounds lost`);
  contention.times = 0;
  const { outcome, busy } = await untilAnswered(scene, process, mine);
  console.log(`contention: ${beaten} rounds lost, ${busy.length + 1} busy answer(s) in all`);
  assert.equal(outcome.answer?.result, 'applied');
  const { state } = await scene.clean().read();
  assert.equal(state.requests[mine.id].seq, outcome.answer.seq, 'its record, at the answered entry');
  assert.equal(state.requests[mine.id].later, undefined, 'applied once: no later entry of its id');
});

test('a writer whose root writes always lose: busy, maybe, its candidate pending; then applied once', T, async () => {
  const scene = new Scenario();
  await scene.withPicture();
  const lose = {
    op: 'putIfMatch',
    key: ROOT,
    fault: 'answer',
    result: { status: 'precondition_failed' },
    times: Infinity,
  };
  scene.fault(lose);
  const mine = scene.version(1);
  const process = scene.process(CONTENDED);
  const lost = await scene.commit(process, mine);
  assertError(lost, 'CATALOG_BUSY', 'maybe');
  assert.equal(lost.error.details.pending, 3, 'its created candidate waits at the tip');
  assert.ok(scene.calls().some((call) => entryAt(3).test(call.key) && call.appliedAt !== null));
  lose.times = 0;
  const { outcome, busy } = await untilAnswered(scene, process, mine);
  console.log(`contention: root writes lost, ${busy.length + 1} busy answer(s) in all`);
  assert.deepEqual(outcome.answer, { result: 'applied', seq: 3 }, 'its own candidate, committed');
});
