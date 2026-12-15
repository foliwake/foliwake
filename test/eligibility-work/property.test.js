// Seeded interleavings of requests, aborts, declared sizes, finished and failed reads, the passing of time
// and late timer delivery, over several handlers on one gate. A model kept by the test, apart from the
// module, says what each share must hold: one reservation per running read, of its kind's ceiling until a
// size is declared, then of that size. After every step the caps hold and every share holds exactly what
// the model says. Every outcome is checked against the events the test generated. At the end nothing is
// reserved, queued, timed or unsettled.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createWorkGate } from '../../packages/origin/dist/eligibility-work.js';

import { seeded } from '../eligibility-index/helpers.js';
import { ROOT, SHARD, handlerOn, keyOf, laggingClock, settle, track } from './helpers.js';

const WAIT_MS = 1_000;
/** One world in ten has a zero wait: only what has room at once is admitted. */
const ZERO_WAIT_SHARE = 0.1;
const pick = (random, items) => (items.length ? items[Math.floor(random() * items.length)] : undefined);

function world(random) {
  const clock = laggingClock();
  const processLimits = pick(random, [
    { piecesAtOnce: 4, bytesAtOnce: 4 * 1024 * 1024 },
    { piecesAtOnce: 3, bytesAtOnce: ROOT },
    { piecesAtOnce: 6, bytesAtOnce: 2 * SHARD },
  ]);
  const gate = createWorkGate(processLimits);
  const shareLimits = [undefined, { piecesAtOnce: 2, bytesAtOnce: Math.min(ROOT, processLimits.bytesAtOnce) }];
  const waitMs = random() < ZERO_WAIT_SHARE ? 0 : WAIT_MS;
  const handlers = [0, 1, 2].map((n) => handlerOn(gate, clock, { waitMs, limits: shareLimits[n % 2] }));
  return { clock, gate, handlers, waitMs, requests: [], model: new Map(), resolved: new Set(), rejected: new Set() };
}

const runningReads = (state) => state.handlers.flatMap((handler) => handler.reader.running());

/** The model's view of a read: what it reserves, and whether it declared a size. */
function modelOf(state, read) {
  if (!state.model.has(read)) state.model.set(read, { reserved: read.ceiling, isDeclared: false });
  return state.model.get(read);
}

function request(state, random) {
  const handler = pick(random, state.handlers);
  const key = keyOf(Math.floor(random() * 6));
  const kind = random() < 0.3 ? 'root' : 'shard';
  const controller = random() < 0.5 ? new AbortController() : null;
  const outcome = track(handler.work.get(key, kind, { signal: controller?.signal }));
  state.requests.push({ key, kind, controller, outcome, startedAt: state.clock.now(), abortedWhilePending: false });
}

function abort(state, entry) {
  if (!entry?.controller || entry.controller.signal.aborted) return;
  if (!entry.outcome.isSettled) entry.abortedWhilePending = true;
  entry.controller.abort();
}

function declare(state, random) {
  const read = pick(
    random,
    runningReads(state).filter((candidate) => !modelOf(state, candidate).isDeclared),
  );
  if (!read) return;
  const model = modelOf(state, read);
  const size = Math.floor(random() * read.ceiling * 1.2);
  const isAccepted = read.declare(size);
  assert.equal(isAccepted, size <= read.ceiling, 'a size is accepted exactly when it is within the ceiling');
  model.isDeclared = true;
  if (isAccepted) model.reserved = size;
}

function endRead(state, random) {
  const read = pick(random, runningReads(state));
  if (!read) return;
  const result = { key: read.key, kind: read.kind, endedAt: state.clock.now() };
  if (random() < 0.2) {
    const error = Object.assign(new Error('store error'), result);
    state.rejected.add(error);
    read.reject(error);
  } else {
    state.resolved.add(result);
    read.resolve(result);
  }
}

function step(state, random) {
  const roll = random();
  if (roll < 0.35) request(state, random);
  else if (roll < 0.47) abort(state, pick(random, state.requests));
  else if (roll < 0.6) declare(state, random);
  else if (roll < 0.8) endRead(state, random);
  else if (roll < 0.9) state.clock.advance(Math.floor(random() * 700));
  else state.clock.lag(Math.floor(random() * 700));
}

function assertWithin(usage, limits, label) {
  assert.ok(usage.pieces <= limits.piecesAtOnce, `${label}: pieces over the cap`);
  assert.ok(usage.pieces <= 1 || usage.bytes <= limits.bytesAtOnce, `${label}: bytes over the cap`);
}

/** What one share must hold by the model: its running reads, their reserved bytes, its queued flights. */
function expectedUsage(state, handler) {
  const running = handler.reader.running();
  const reserved = running.reduce((sum, read) => sum + modelOf(state, read).reserved, 0);
  const runningFlights = running.filter((read) => !read.signal.aborted).length;
  return { pieces: running.length, bytes: reserved, queued: handler.work.inFlight() - runningFlights };
}

function assertAccounting(state) {
  const total = { pieces: 0, bytes: 0, queued: 0 };
  for (const handler of state.handlers) {
    const expected = expectedUsage(state, handler);
    assert.deepEqual(handler.share.usage(), expected, 'the share holds what the model says');
    assertWithin(expected, handler.share.limits, 'share');
    for (const field of Object.keys(total)) total[field] += expected[field];
  }
  assert.deepEqual(state.gate.usage(), total, 'the process holds the sum of the shares');
  assertWithin(total, state.gate.limits, 'process');
}

function noteSettled(state) {
  for (const entry of state.requests) {
    if (entry.outcome.isSettled && entry.settledAt === undefined) entry.settledAt = state.clock.now();
  }
}

function assertOutcome(state, entry) {
  const { key, kind, outcome, startedAt, settledAt } = entry;
  assert.ok(outcome.isSettled && settledAt !== undefined, 'every request settles, at a noted time');
  if (outcome.error) {
    assert.ok(state.rejected.has(outcome.error), 'an error only from a read the test failed');
    assert.deepEqual([outcome.error.key, outcome.error.kind], [key, kind], 'the failure of its own piece');
    assert.ok(outcome.error.endedAt >= startedAt, 'a failure after the request began');
    return;
  }
  const { value } = outcome;
  if (entry.abortedWhilePending) assert.deepEqual(value, { status: 'incomplete', reason: 'aborted' });
  if (value.status === 'read') {
    assert.ok(state.resolved.has(value.value), 'a value only from a read the test finished');
    assert.deepEqual([value.value.key, value.value.kind], [key, kind], 'the value of its own key and kind');
  } else if (value.reason === 'aborted') {
    assert.ok(entry.abortedWhilePending, 'aborted only when its own signal aborted while it waited');
  } else {
    assert.equal(value.reason, 'busy', 'no other outcome exists');
    assert.ok(settledAt - startedAt >= state.waitMs, 'busy only after the wait');
  }
}

const isQuiet = (state) => {
  const usage = state.gate.usage();
  return usage.pieces === 0 && usage.queued === 0;
};

// Every request leaves: aborted, timed out, or answered. A request that leaves the queue can let another in.
async function drain(state) {
  // One at a time: an abort can let another flight in, whose overdue requests settle at once; the next
  // abort must see that before it decides whether its request was still waiting.
  for (const entry of state.requests) {
    abort(state, entry);
    await settle(1);
    noteSettled(state);
  }
  for (let round = 0; round < 50 && !isQuiet(state); round += 1) {
    for (const read of runningReads(state)) {
      const result = { key: read.key, kind: read.kind, endedAt: state.clock.now() };
      state.resolved.add(result);
      read.resolve(result);
    }
    await settle();
    noteSettled(state);
    state.clock.advance(WAIT_MS);
    await settle();
    noteSettled(state);
  }
}

async function runSeed(seed) {
  const random = seeded(seed);
  const state = world(random);
  for (let n = 0; n < 150; n += 1) {
    step(state, random);
    await settle(3);
    noteSettled(state);
    assertAccounting(state);
  }
  await drain(state);
  for (const entry of state.requests) assertOutcome(state, entry);
  assert.deepEqual(state.gate.usage(), { pieces: 0, bytes: 0, queued: 0 }, `seed ${seed}: leaked room`);
  assert.equal(state.clock.pendingTimers(), 0, `seed ${seed}: a timer left behind`);
  for (const handler of state.handlers) assert.equal(handler.work.inFlight(), 0, `seed ${seed}: a flight left`);
}

test('reservations match an independent model over 100 seeded interleavings, late timers included', async () => {
  for (let seed = 1; seed <= 100; seed += 1) {
    await runSeed(seed).catch((error) => {
      error.message = `seed ${seed}: ${error.message}`;
      throw error;
    });
  }
});
