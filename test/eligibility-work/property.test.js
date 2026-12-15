// Seeded interleavings of requests, aborts, declared sizes, finished and failed reads and the passing of
// time, over several handlers on one gate. After every step the caps hold and the accounting is exact;
// at the end nothing is reserved, queued, timed or unsettled.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createManualClock, createWorkGate } from '../../packages/origin/dist/eligibility-work.js';

import { seeded } from '../eligibility-index/helpers.js';
import { ROOT, SHARD, handlerOn, keyOf, settle, track } from './helpers.js';

const WAIT_MS = 1_000;
const pick = (random, items) => items[Math.floor(random() * items.length)];

function world(random) {
  const clock = createManualClock();
  const processLimits = pick(random, [
    { piecesAtOnce: 4, bytesAtOnce: 4 * 1024 * 1024 },
    { piecesAtOnce: 3, bytesAtOnce: ROOT },
    { piecesAtOnce: 6, bytesAtOnce: 2 * SHARD },
  ]);
  const gate = createWorkGate(processLimits);
  const shareLimits = [undefined, { piecesAtOnce: 2, bytesAtOnce: Math.min(ROOT, processLimits.bytesAtOnce) }];
  const handlers = [0, 1, 2].map((n) => handlerOn(gate, clock, { waitMs: WAIT_MS, limits: shareLimits[n % 2] }));
  return { clock, gate, handlers, requests: [], controllers: [] };
}

function request(state, random) {
  const handler = pick(random, state.handlers);
  const key = keyOf(Math.floor(random() * 6));
  const kind = random() < 0.3 ? 'root' : 'shard';
  const controller = random() < 0.5 ? new AbortController() : null;
  if (controller) state.controllers.push(controller);
  const outcome = track(handler.work.get(key, kind, { signal: controller?.signal }));
  state.requests.push({ key, kind, outcome, startedAt: state.clock.now() });
}

function runningReads(state) {
  return state.handlers.flatMap((handler) => handler.reader.running());
}

function endRead(state, random) {
  const read = pick(random, runningReads(state));
  if (!read) return;
  if (random() < 0.5) read.declare(Math.floor(random() * read.ceiling * 1.2));
  if (random() < 0.2) read.reject(new Error('store error'));
  else read.resolve({ key: read.key, kind: read.kind });
}

function step(state, random) {
  const roll = random();
  if (roll < 0.45) request(state, random);
  else if (roll < 0.6) pick(random, state.controllers)?.abort();
  else if (roll < 0.85) endRead(state, random);
  else state.clock.advance(Math.floor(random() * 700));
}

function assertWithin(usage, limits, label) {
  assert.ok(usage.pieces <= limits.piecesAtOnce, `${label}: pieces over the cap`);
  assert.ok(usage.pieces <= 1 || usage.bytes <= limits.bytesAtOnce, `${label}: bytes over the cap`);
  assert.ok(usage.pieces >= 0 && usage.bytes >= 0 && usage.queued >= 0, `${label}: negative usage`);
}

function assertAccounting(state) {
  const total = { pieces: 0, bytes: 0, queued: 0 };
  for (const handler of state.handlers) {
    const usage = handler.share.usage();
    assertWithin(usage, handler.share.limits, 'share');
    assert.equal(usage.pieces, handler.reader.running().length, 'a reservation per running read, no more');
    for (const field of Object.keys(total)) total[field] += usage[field];
  }
  assertWithin(state.gate.usage(), state.gate.limits, 'process');
  assert.deepEqual(state.gate.usage(), total, 'the shares sum to the process');
}

// Every request that settled in this step: when, by the manual clock.
function noteSettled(state) {
  for (const entry of state.requests) {
    if (entry.outcome.isSettled && entry.settledAt === undefined) entry.settledAt = state.clock.now();
  }
}

function assertOutcome({ key, kind, outcome, startedAt, settledAt }) {
  if (outcome.error) return;
  const { value } = outcome;
  assert.ok(value.status === 'read' || value.status === 'incomplete', 'no other outcome exists');
  if (value.status === 'read') assert.deepEqual(value.value, { key, kind }, 'the value of its own key and kind');
  if (value.reason === 'busy') assert.ok(settledAt - startedAt >= WAIT_MS, 'busy only after the wait');
}

const isQuiet = (state) => {
  const usage = state.gate.usage();
  return usage.pieces === 0 && usage.queued === 0;
};

// Every request leaves: aborted, timed out, or answered. A request that leaves the queue can let another in.
async function drain(state) {
  for (const controller of state.controllers) controller.abort();
  for (let round = 0; round < 50 && !isQuiet(state); round += 1) {
    for (const read of runningReads(state)) read.resolve({ key: read.key, kind: read.kind });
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
  for (const entry of state.requests) {
    assert.ok(entry.outcome.isSettled, `seed ${seed}: a request never settled`);
    assertOutcome(entry);
  }
  assert.deepEqual(state.gate.usage(), { pieces: 0, bytes: 0, queued: 0 }, `seed ${seed}: leaked room`);
  assert.equal(state.clock.pendingTimers(), 0, `seed ${seed}: a timer left behind`);
  for (const handler of state.handlers) assert.equal(handler.work.inFlight(), 0, `seed ${seed}: a flight left`);
}

test('no leaked reservations, caps kept, exact accounting, over 100 seeded interleavings', async () => {
  for (let seed = 1; seed <= 100; seed += 1) await runSeed(seed);
});
