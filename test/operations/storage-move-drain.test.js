// The drain of a stopped cancel or removal (src/operations/storage-move/drain.ts) against clock jumps: a process
// measures every wait with its monotonic clock from the moment it first sees a drain, so a wall clock set
// forward does not end it early and one set back does not stretch it past one full drain; a restarted process
// (it forgets what it saw) keeps the storage closed for one full drain from its first sight, wherever the wall
// clock puts the recorded end; only an end more than one full drain in the past is over at once.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

import {
  drainBounds,
  drainClock,
  drainingOnto,
  forgetDrainSightings,
  recordDrain,
} from '../../dist/operations/storage-move/drain.js';
import { openMoveStore } from '../../dist/operations/storage-move/move-store.js';
import { deleteBounds } from '../../dist/store/bucket-admin.js';

const dir = mkdtempSync(path.join(os.tmpdir(), 'foliwake-move-drain-'));
const real = { ...drainClock };
const clock = { wall: 1_000_000, monotonic: 0 };
after(() => {
  Object.assign(drainClock, real);
  Object.assign(deleteBounds, { timeoutMs: 30_000 });
  Object.assign(drainBounds, { marginMs: 30_000 });
  rmSync(dir, { recursive: true, force: true });
});

const DRAIN = 1000;
beforeEach(() => {
  Object.assign(deleteBounds, { timeoutMs: 600 });
  Object.assign(drainBounds, { marginMs: 400 });
  Object.assign(drainClock, { wall: () => clock.wall, monotonic: () => clock.monotonic });
  forgetDrainSightings();
});

const place = { kind: 'local', endpoint: 'file:///data/storage', bucket: 'site-a', region: '' };
let n = 0;

/** A state database with one move of site `a` to the target `t`. */
async function oneMove() {
  n += 1;
  const store = openMoveStore(path.join(dir, `state-${n}`, 'publisher.sqlite'));
  const id = `sm_${String(n).padStart(32, '0')}`;
  const to = { ...place, bucket: 'site-b' };
  const move = {
    id,
    site: 'a',
    from: place,
    to,
    fromTarget: 'f',
    toTarget: 't',
    ontoPrevious: false,
    requestedBy: 'x',
  };
  await store.ledger.createMove(move);
  return { store, id };
}

/** Moves both clocks: the wall by `wall`, the monotonic one by `monotonic`. */
function advance({ wall = 0, monotonic = 0 }) {
  clock.wall += wall;
  clock.monotonic += monotonic;
}

test('a wall clock set forward does not end the drain; the monotonic time does', async () => {
  const { store, id } = await oneMove();
  recordDrain(store.db, id, 'to');
  assert.equal(drainingOnto(store.db, 'a', 't'), true);
  advance({ wall: 10 * DRAIN });
  assert.equal(drainingOnto(store.db, 'a', 't'), true, 'a forward step does not release it');
  advance({ monotonic: DRAIN + 1 });
  assert.equal(drainingOnto(store.db, 'a', 't'), false);
  assert.equal(drainingOnto(store.db, 'a', 'f'), false, 'only the storage it was emptying');
  store.close();
});

test('a restart after a forward step that leaves the end ahead still waits one full drain', async () => {
  const { store, id } = await oneMove();
  recordDrain(store.db, id, 'to');
  forgetDrainSightings();
  advance({ wall: (3 * DRAIN) / 4 });
  assert.equal(drainingOnto(store.db, 'a', 't'), true);
  advance({ monotonic: DRAIN - 1 });
  assert.equal(drainingOnto(store.db, 'a', 't'), true, 'not only the wall-clock remainder');
  advance({ monotonic: 2 });
  assert.equal(drainingOnto(store.db, 'a', 't'), false);
  store.close();
});

test('a wall clock set back does not stretch the drain past one full drain', async () => {
  const { store, id } = await oneMove();
  recordDrain(store.db, id, 'to');
  forgetDrainSightings();
  advance({ wall: -10 * DRAIN });
  assert.equal(drainingOnto(store.db, 'a', 't'), true);
  advance({ monotonic: DRAIN + 1 });
  assert.equal(drainingOnto(store.db, 'a', 't'), false);
  store.close();
});

test('a restart that finds an end just passed keeps the storage closed for one full drain from its start', async () => {
  const { store, id } = await oneMove();
  recordDrain(store.db, id, 'to');
  forgetDrainSightings();
  advance({ wall: DRAIN + DRAIN / 2 });
  assert.equal(drainingOnto(store.db, 'a', 't'), true, 'passed by less than one drain: closed');
  advance({ monotonic: DRAIN - 1 });
  assert.equal(drainingOnto(store.db, 'a', 't'), true);
  advance({ monotonic: 2 });
  assert.equal(drainingOnto(store.db, 'a', 't'), false);
  store.close();
});

test('an end more than one full drain in the past is over at once', async () => {
  const { store, id } = await oneMove();
  recordDrain(store.db, id, 'to');
  forgetDrainSightings();
  advance({ wall: 2 * DRAIN + 1 });
  assert.equal(drainingOnto(store.db, 'a', 't'), false);
  store.close();
});
