// The dispatch gate of an inspection (src/inspect/lanes.ts, lifetimes.ts): the build and phase deadlines are
// checked by the clock's current time before every store call and before a finished build is accepted, so a
// deadline whose timer has not run yet (a busy event loop) still stops the work.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openInspection } from '../../dist/inspect/boundary.js';
import { RequestBudget } from '../../dist/inspect/budget.js';
import { Lanes } from '../../dist/inspect/lanes.js';
import { InspectSlots, Latch, answerWithin } from '../../dist/inspect/lifetimes.js';
import { DEFAULT_LIMITS } from '../../dist/inspect/limits.js';
import { createFakeClock } from '../helpers/fake-clock.js';

const SITE = { store: { endpoint: 'https://s3.example.com', bucket: 'b' }, stateDir: '/x', dbPath: '/x/db' };
const CR = `cr_${'1'.repeat(64)}`;

function setup() {
  const fake = createFakeClock();
  const calls = [];
  const store = {
    get: async () => ({ status: 'missing' }),
    readBounded: async (key) => (calls.push(key), { status: 'missing' }),
  };
  const budget = new RequestBudget(DEFAULT_LIMITS, fake.clock);
  const lanes = new Lanes({ concurrency: 8, clock: fake.clock, deadline: budget.deadline });
  const inspection = openInspection({ site: SITE, budget, store });
  return { ...fake, calls, budget, lanes, inspection };
}

test('a build deadline passed by the clock, its timer not run yet: no store call is dispatched', async () => {
  const { jump, calls, lanes, inspection, budget } = setup();
  const storage = inspection.forPhase(lanes.queue('records'));
  jump(10_001);
  await assert.rejects(storage.contentRelease('live', CR), { name: 'InspectStop', reason: 'time' });
  assert.deepEqual(calls, []);
  assert.equal(lanes.stoppedBy, 'time');
  assert.equal(budget.use().timeMs, 10_001, 'the overrun is reported');
});

test('a phase deadline passed by the clock stops its queue before dispatch; the next phase runs', async () => {
  const { jump, calls, lanes, inspection } = setup();
  const presence = lanes.queue('presence', { deadline: 7000 });
  jump(7500);
  await assert.rejects(inspection.forPhase(presence).contentRelease('live', CR), { reason: 'phase-time' });
  assert.equal(presence.stoppedBy, 'phase-time');
  assert.equal((await inspection.forPhase(lanes.queue('retention')).contentRelease('live', CR)).status, 'missing');
  assert.equal(calls.length, 1);
});

test('a build that finishes after its deadline, before the timer ran, is answered as stopped by time', async () => {
  const { jump, clock, lanes } = setup();
  const build = (async () => jump(10_500))();
  const snapshot = (stoppedBy) => ({ stoppedBy });
  const slot = new InspectSlots().acquire('s');
  const answer = await answerWithin({ build, lanes, latch: new Latch(), slot, clock, snapshot });
  assert.deepEqual(answer, { stoppedBy: 'time' });
});

test('a build that fails after its deadline, before the timer ran, is answered as stopped by time', async () => {
  const { jump, clock, lanes } = setup();
  const build = (async () => {
    jump(10_500);
    throw new Error('a late failure');
  })();
  const snapshot = (stoppedBy) => ({ stoppedBy });
  const slot = new InspectSlots().acquire('s');
  const answer = await answerWithin({ build, lanes, latch: new Latch(), slot, clock, snapshot });
  assert.deepEqual(answer, { stoppedBy: 'time' });
  assert.equal(lanes.signal.aborted, true);
});

test('a build that fails before its deadline still fails the answer', async () => {
  const { jump, clock, lanes } = setup();
  const build = (async () => {
    jump(500);
    throw new Error('an early failure');
  })();
  const slot = new InspectSlots().acquire('s');
  const answering = answerWithin({ build, lanes, latch: new Latch(), slot, clock, snapshot: () => ({}) });
  await assert.rejects(answering, /an early failure/);
});
