// Scheduling and lifetimes of an inspection (src/inspect/lanes.ts, lifetimes.ts, boundary.ts) on a fake clock.
// Timeline: the build deadline is 10 s; presence starts at 0 with no preparation, so its phase deadline is 7 s.
// A deadline that fires at the same instant as a settlement wins. Hung store calls are deferred promises, released
// in `finally`; a real-time watchdog fails a test that hangs.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openInspection } from '../../dist/inspect/boundary.js';
import { RequestBudget } from '../../dist/inspect/budget.js';
import { parsePublicObject, probeOf } from '../../dist/inspect/keys.js';
import { Lanes } from '../../dist/inspect/lanes.js';
import { InspectSlots, Latch, answerWithin } from '../../dist/inspect/lifetimes.js';
import { DEFAULT_LIMITS } from '../../dist/inspect/limits.js';
import { createFakeClock, deferred, settle, watchdog } from '../helpers/fake-clock.js';

const HEX = (i) => i.toString(16).padStart(64, '0');
const probe = (i) => probeOf(parsePublicObject(`media/${HEX(i)}.webp`, 'live'));
const SITE = { store: { endpoint: 'https://s3.example.com', bucket: 'b' }, stateDir: '/nonexistent', dbPath: '/none' };
const record = (i) => `content-releases/cr_${HEX(i)}.json`;

/** A store whose calls take `ms` on the fake clock, or hang until released. */
function timedStore(clock, { ms = 2000, hang = false } = {}) {
  const stats = { started: 0, settled: 0, inFlight: 0, maxInFlight: 0 };
  const hung = [];
  const begin = () => {
    stats.started += 1;
    stats.inFlight += 1;
    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
  };
  const end = (value) => {
    stats.settled += 1;
    stats.inFlight -= 1;
    return value;
  };
  const later = (value) => {
    begin();
    if (hang) {
      const d = deferred();
      hung.push(d);
      return d.promise.then(() => end(value));
    }
    return new Promise((resolve) => clock.after(ms, () => resolve(end(value))));
  };
  const store = {
    head: () => later({ status: 'ok', size: 1, contentType: 'image/webp' }),
    readBounded: () => later({ status: 'ok', body: Buffer.from('{}'), token: '"t"', contentType: null }),
    get: () => later({ status: 'missing' }),
  };
  return { store, stats, release: () => hung.forEach((d) => d.resolve()) };
}

function setup(clock, store, limits = {}) {
  const budget = new RequestBudget({ ...DEFAULT_LIMITS, ...limits }, clock);
  const lanes = new Lanes({ concurrency: budget.limits.concurrency, clock, deadline: budget.deadline });
  const inspection = openInspection({ site: SITE, budget, store });
  return { budget, lanes, inspection, latch: new Latch() };
}

/** Presence over `checkable` probes, then retention over `records` record reads, as a build runs them. */
async function miniBuild({ budget, lanes, inspection, latch }, state, { checkable, records = 40 }) {
  const presence = lanes.queue('presence', { deadline: budget.phaseDeadline(budget.limits.presenceShare) });
  const checks = inspection.forPhase(presence);
  const heads = Array.from({ length: checkable }, (_, i) =>
    checks.head(probe(i)).then((answer) => latch.write(() => state.presence.push(answer))),
  );
  await Promise.race([Promise.allSettled(heads), presence.whenStopped()]);
  state.presenceStop = presence.stoppedBy;
  const retention = lanes.queue('retention');
  state.retentionQueue = retention;
  const reads = inspection.forPhase(retention);
  const scans = Array.from({ length: records }, (_, i) =>
    reads.records.get(record(i)).then(() => latch.write(() => (state.scanned += 1))),
  );
  await Promise.race([Promise.allSettled(scans), retention.whenStopped()]);
}

function answer(clock, context, state, options, slot) {
  const build = miniBuild(context, state, options);
  const snapshot = (stoppedBy) => ({
    at: clock.now(),
    completed: state.presence.length,
    scanned: state.scanned,
    outstanding: context.lanes.outstanding,
    stoppedBy,
    presenceStop: state.presenceStop,
    retentionStop: state.retentionQueue?.stoppedBy ?? null,
  });
  const { lanes, latch } = context;
  return answerWithin({ build, lanes, latch, slot, clock, snapshot });
}

const fresh = () => ({ presence: [], scanned: 0, presenceStop: null, retentionQueue: null });

test('slow head: four rounds of presence, then retention until the deadline', async () => {
  const dog = watchdog(20_000);
  const { clock, advance } = createFakeClock();
  const timed = timedStore(clock);
  try {
    const context = setup(clock, timed.store);
    const state = fresh();
    const slots = new InspectSlots();
    const answered = answer(clock, context, state, { checkable: 100 }, slots.acquire('s'));
    await advance(10_000);
    const result = await Promise.race([answered, dog.fired]);
    assert.equal(result.at, 10_000);
    assert.equal(result.completed, 32, 'dispatched at 0, 2, 4 and 6 s; the 6 s round settles at 8 s');
    assert.equal(result.presenceStop, 'phase-time');
    assert.equal(timed.stats.started - 8, 32, 'presence started 32 heads; retention started 8 reads at 8 s');
    assert.equal(result.outstanding, 8, 'the retention reads that settle at 10 s are in flight at the answer');
    assert.equal(result.scanned, 0);
    assert.equal(result.stoppedBy, 'time');
    assert.equal(context.budget.used('checks'), 32, 'refused calls never took a check');
    assert.equal(timed.stats.maxInFlight, 8);
    await advance(1);
    assert.equal(state.scanned, 0, 'late results do not change the sealed state');
    assert.equal(slots.held, 0, 'the slot is free once the lanes drained');
  } finally {
    timed.release();
    dog.cancel();
  }
});

test('hanging head: presence stops at 7 s, retention gets no lane, the site stays busy while draining', async () => {
  const dog = watchdog(20_000);
  const { clock, advance } = createFakeClock();
  const timed = timedStore(clock, { hang: true });
  try {
    const context = setup(clock, timed.store);
    const state = fresh();
    const slots = new InspectSlots();
    const answered = answer(clock, context, state, { checkable: 100 }, slots.acquire('s'));
    await advance(10_000);
    const result = await Promise.race([answered, dog.fired]);
    assert.equal(result.at, 10_000);
    assert.equal(timed.stats.started, 8);
    assert.equal(result.outstanding, 8, 'inFlightAtAnswer 8');
    assert.equal(result.presenceStop, 'phase-time');
    assert.equal(result.retentionStop, 'lanes-busy');
    const busy = (() => {
      try {
        slots.acquire('s');
      } catch (error) {
        return error;
      }
    })();
    assert.equal(busy.code, 'INSPECT_BUSY');
    assert.deepEqual(busy.details, { draining: true, outstanding: 8, since: 10_000 });
    timed.release();
    await settle();
    assert.equal(slots.held, 0);
    slots.acquire('s').release();
  } finally {
    timed.release();
    dog.cancel();
  }
});

test('two hanging sites hold the process: a third site is refused until one drains', async () => {
  const dog = watchdog(20_000);
  const { clock, advance } = createFakeClock();
  const stores = [timedStore(clock, { hang: true }), timedStore(clock, { hang: true })];
  try {
    const slots = new InspectSlots(2);
    const answers = stores.map((timed, i) =>
      answer(clock, setup(clock, timed.store), fresh(), { checkable: 10 }, slots.acquire(`site-${i}`)),
    );
    await advance(10_000);
    await Promise.race([Promise.all(answers), dog.fired]);
    assert.throws(() => slots.acquire('third'), { code: 'INSPECT_BUSY' });
    stores[0].release();
    await settle();
    slots.acquire('third').release();
  } finally {
    stores.forEach((timed) => timed.release());
    dog.cancel();
  }
});

test('a phase stop leaves the next phase running; a build stop ends every queue', async () => {
  const { clock, advance } = createFakeClock();
  const timed = timedStore(clock, { ms: 100 });
  const { lanes } = setup(clock, timed.store);
  const first = lanes.queue('first');
  const second = lanes.queue('second');
  first.stop('checks');
  await assert.rejects(
    first.run(
      () => null,
      async () => 1,
    ),
    { name: 'InspectStop', reason: 'checks' },
  );
  assert.equal(
    await second.run(
      () => null,
      async () => 2,
    ),
    2,
  );
  lanes.stop('client-gone');
  await assert.rejects(
    second.run(
      () => null,
      async () => 3,
    ),
    { reason: 'client-gone' },
  );
  assert.equal(first.stoppedBy, 'checks', 'a queue keeps its own stop');
  assert.equal(second.stoppedBy, 'client-gone');
  assert.equal(lanes.signal.aborted, true, 'the build signal aborts on the build stop');
  await advance(1);
});

test('1,000 checkable on a fast store: exactly 300 head calls, then the queue stops on the refusal', async () => {
  const { clock } = createFakeClock();
  const calls = { head: 0 };
  const store = { get: async () => ({ status: 'missing' }), head: async () => (calls.head++, { status: 'missing' }) };
  const { inspection, lanes } = setup(clock, store);
  const queue = lanes.queue('presence');
  const checks = inspection.forPhase(queue);
  const results = await Promise.allSettled(Array.from({ length: 1000 }, (_, i) => checks.head(probe(i))));
  assert.equal(calls.head, 300);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 300);
  assert.equal(queue.stoppedBy, 'checks');
  assert.ok(results.filter((r) => r.status === 'rejected').every((r) => r.reason.reason === 'checks'));
});

test('a client that goes away: no call starts after the abort', async () => {
  const { clock, advance } = createFakeClock();
  const timed = timedStore(clock, { ms: 1000 });
  const client = new AbortController();
  const budget = new RequestBudget(DEFAULT_LIMITS, clock);
  const lanes = new Lanes({ concurrency: 8, clock, deadline: budget.deadline, signal: client.signal });
  const checks = openInspection({ site: SITE, budget, store: timed.store }).forPhase(lanes.queue('presence'));
  const all = Promise.allSettled(Array.from({ length: 50 }, (_, i) => checks.head(probe(i))));
  await settle();
  assert.equal(timed.stats.started, 8);
  client.abort();
  await advance(5000);
  const results = await all;
  assert.equal(timed.stats.started, 8, 'nothing was dispatched after the abort');
  assert.equal(lanes.stoppedBy, 'client-gone');
  assert.equal(results.filter((r) => r.status === 'rejected').length, 42);
});

test('a late settlement: the slot is reusable exactly once, and the sent answer does not change', async () => {
  const dog = watchdog(20_000);
  const { clock, advance } = createFakeClock();
  const timed = timedStore(clock, { hang: true });
  try {
    const slots = new InspectSlots();
    const state = fresh();
    const answered = answer(clock, setup(clock, timed.store), state, { checkable: 3 }, slots.acquire('s'));
    await advance(10_000);
    const sent = await Promise.race([answered, dog.fired]);
    const copy = structuredClone(sent);
    timed.release();
    await settle();
    assert.deepEqual(sent, copy);
    assert.equal(state.presence.length, 0, 'the late heads were dropped by the sealed latch');
    const again = slots.acquire('s');
    assert.throws(() => slots.acquire('s'), { code: 'INSPECT_BUSY' }, 'held again by the new build only');
    again.release();
    again.release();
    assert.equal(slots.held, 0);
  } finally {
    timed.release();
    dog.cancel();
  }
});

test('mixed phases never hold more than 8 lanes', async () => {
  const { clock, advance } = createFakeClock();
  const timed = timedStore(clock, { ms: 300 });
  const { inspection, lanes } = setup(clock, timed.store);
  const phases = ['a', 'b', 'c'].map((name) => inspection.forPhase(lanes.queue(name)));
  const work = [];
  for (let i = 0; i < 30; i += 1) {
    work.push(phases[i % 3].head(probe(i)), phases[(i + 1) % 3].records.get(record(i)));
  }
  await advance(3000);
  await Promise.allSettled(work);
  assert.equal(timed.stats.maxInFlight, 8);
  assert.equal(timed.stats.started, 60);
});
