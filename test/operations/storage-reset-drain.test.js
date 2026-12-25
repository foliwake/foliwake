// A storage reset that goes on from a stopped one waits until deletes of the stopped one can no longer land
// (awaitEarlierDeletes of src/operations/storage-reset.ts, on the drain of storage-move/drain.ts): only when the stopped
// run may have deleted, once for each run that may have, also across a run that stopped while it waited. And while the
// storage is not emptied, nothing but the reset binds the site.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

import { drainBounds, forgetDrainSightings } from '../../dist/operations/storage-move/drain.js';
import {
  awaitEarlierDeletes,
  noteDeleting,
  readResetMarker,
  writeResetMarker,
} from '../../dist/operations/storage-reset.js';
import { refuseUnfinishedReset } from '../../dist/sites/unfinished-reset.js';
import { deleteBounds } from '../../dist/store/bucket-admin.js';

const DRAIN_MS = 300;
const STEPS = ['archive-state', 'clear-state', 'clear-storage', 'bind'];
let stateDir;

before(async () => {
  Object.assign(deleteBounds, { timeoutMs: DRAIN_MS - 100 });
  Object.assign(drainBounds, { marginMs: 100 });
  stateDir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-reset-drain-'));
});
after(async () => {
  Object.assign(deleteBounds, { timeoutMs: 30_000 });
  Object.assign(drainBounds, { marginMs: 30_000 });
  await rm(stateDir, { recursive: true, force: true });
});
beforeEach(() => forgetDrainSightings());

/** The record of a reset that stopped after the first `count` steps. */
async function stoppedAfter(count) {
  const at = { site: 'a', storageTarget: 't', startedAt: '2026-01-05T09:00:00Z', archive: 'reset-20260105T090000Z' };
  await writeResetMarker(stateDir, { schema: 'site-reset-storage/1', ...at, rev: null, done: STEPS.slice(0, count) });
}

/** Another process goes on from the record; how long it waited, and whether it deletes after that. */
async function resumed({ deletes = false } = {}) {
  forgetDrainSightings();
  const marker = await readResetMarker(stateDir);
  const started = performance.now();
  await awaitEarlierDeletes(stateDir, marker);
  if (deletes) await noteDeleting(stateDir, marker);
  return performance.now() - started;
}

const refusal = () =>
  refuseUnfinishedReset({ id: 'a', stateDir }).then(
    () => null,
    ({ code }) => code,
  );

const ROWS = [
  { count: 1, name: 'before the state was cleared', waits: false, refused: 'SITE_RESET_UNFINISHED' },
  { count: 2, name: 'while the storage was emptied', waits: true, refused: 'SITE_RESET_UNFINISHED' },
  { count: 3, name: 'after the storage was emptied', waits: false, refused: null },
];
for (const { count, name, waits, refused } of ROWS) {
  test(`a reset that stopped ${name}: the next run ${waits ? 'waits' : 'goes on at once'}`, async () => {
    await stoppedAfter(count);
    assert.equal(await refusal(), refused);
    assert.equal((await resumed()) >= DRAIN_MS - 5, waits);
  });
}

test('every run that may have deleted is waited for, and one that stopped while it waited changes nothing', async () => {
  await stoppedAfter(2);
  assert.ok((await resumed()) >= DRAIN_MS - 5, 'the first run may have deleted');
  assert.ok((await resumed({ deletes: true })) >= DRAIN_MS - 5, 'a new process waits a full drain of its own');
  assert.equal((await readResetMarker(stateDir)).drainUntil, undefined, 'the run that deletes leaves no old drain');
  await new Promise((resolve) => setTimeout(resolve, 2 * DRAIN_MS + 50));
  assert.ok((await resumed()) >= DRAIN_MS - 5, 'its own deletes are waited for, however long ago it began');
});

test('a site without a reset is bound as before', async () => {
  await rm(path.join(stateDir, 'reset-storage.json'));
  assert.equal(await refusal(), null);
});
