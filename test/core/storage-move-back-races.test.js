// Races around a move back onto the kept old copy (src/core/sites/storage/cancel-handler.ts, move-ports.ts,
// src/operations/storage-move/move-runs.ts, saved-refs.ts, ref-writes.ts):
//   - a move back whose run recovery settled while its process still works, then cancelled: the run can no
//     longer bring the cancelled move back, and the old copy stays as it was;
//   - a cancel that loses its claim while it puts the old copy's refs back, after which another cancel ends,
//     and a new move back makes the old copy the site's storage: the slow cancel never writes the live refs;
//   - a cancel whose delete was sent and stalled when recovery took it: no move goes onto that storage, and
//     the replacement deletes nothing there, until the delete can no longer land; then the new move back's
//     files stay.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { drainBounds } from '../../dist/operations/storage-move/drain.js';
import { savedRefTestHooks } from '../../dist/operations/storage-move/saved-refs.js';
import { bucketDeleteTestHooks, deleteBounds } from '../../dist/store/bucket-admin.js';
import { moveTestHooks } from '../../dist/operations/storage-move/run-types.js';
import { closeLocalStores } from '../../dist/store/index.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { deleteTestBucket } from '../store/helpers.js';
import { coreErrorOf } from './helpers.js';
import {
  finished,
  freshBucket,
  ok,
  previewAndPublish,
  readJsonKey,
  s3Target,
  seaweed,
  skipStore,
  snapshotOf,
  startMove,
  storeOf,
  s3Config,
  servedPage,
  twoLiveSites,
  withCore,
  withStateDb,
} from './storage-move-site.js';

const made = [];
let fixture;
const BACK = { kind: 'previous' };

describe('races around a move back', { skip: skipStore, timeout: 900_000 }, () => {
  before(async () => {
    fixture = await twoLiveSites(made);
  });
  after(async () => {
    bucketDeleteTestHooks.beforeSend = undefined;
    Object.assign(deleteBounds, { timeoutMs: 30_000 });
    Object.assign(drainBounds, { marginMs: 30_000 });
    moveTestHooks.atPhase = undefined;
    savedRefTestHooks.beforeRestore = undefined;
    closeLocalStores();
    closeSiteStores();
    for (const bucket of made) await deleteTestBucket({ ...seaweed, bucket }).catch(() => {});
    await fixture?.project.cleanup();
  });

  const file = () => fixture.project.file;
  const core = (fn) => withCore(file(), fn);
  const viewOf = async () => (await core((caller) => caller.sites.storageMove({ site: 'a' }))).move;
  const cancel = (move) => core((caller) => caller.sites.cancelStorageMove({ site: 'a', move }));
  const recover = () => core((caller) => caller.operations.recover({ site: 'a', waitMs: null }));
  const errorCode = async (promise) => (await coreErrorOf(promise)).coreError.code;
  const expireLease = (id) =>
    withStateDb(file(), 'a', (db) => db.prepare('UPDATE core_operations SET lease_until = 0 WHERE id = ?').run(id));

  async function moveTo(target, atPhase) {
    moveTestHooks.atPhase = atPhase;
    try {
      return await core(async (caller) => finished(caller, await startMove(caller, 'a', target)));
    } finally {
      moveTestHooks.atPhase = undefined;
    }
  }

  let folder;

  test('a settled move back still running is cancelled: it cannot bring the move back', async () => {
    folder = await storeOf(file(), 'a');
    ok(await moveTo(s3Target(await freshBucket(made))), 'a move away, the folder kept');
    await core((caller) => previewAndPublish(caller, 'a', fixture.project.root));
    const oldCopy = await snapshotOf(folder);
    let cancelled = null;
    const run = await moveTo(BACK, async (phase) => {
      if (phase !== 'copied' || cancelled) return;
      const move = await viewOf();
      await expireLease(move.operation);
      await recover();
      cancelled = ok(await core(async (caller) => finished(caller, await cancel(move.id))), 'cancel');
    });
    assert.notEqual(run.state, 'succeeded');
    const after = await viewOf();
    assert.deepEqual([after.state, after.operation], ['cancelled', cancelled.id], 'the run did not bring it back');
    assert.equal((await cancel(after.id)).id, cancelled.id, 'cancelled again: the same cancel');
    assert.deepEqual(await snapshotOf(folder), oldCopy, 'the old copy is as it was');
    const summary = await core((caller) => caller.sites.storageSummary({ site: 'a' }));
    assert.equal(summary.previous.kind, 'local', 'the folder is still the kept old copy');
  });

  test('a cancel that lost its claim while putting refs back never writes the refs of the live site', async () => {
    // Run alone (a name pattern), it moves the site away first: the folder is then the kept old copy.
    if (!folder) {
      folder = await storeOf(file(), 'a');
      ok(await moveTo(s3Target(await freshBucket(made))), 'a move away, the folder kept');
      await core((caller) => previewAndPublish(caller, 'a', fixture.project.root));
    }
    const failed = await moveTo(BACK, (phase) => {
      if (phase === 'final') throw new Error('injected after the final pass');
    });
    assert.equal(failed.state, 'failed');
    const { id } = await viewOf();
    let live = null;
    savedRefTestHooks.beforeRestore = async () => {
      if (live) return;
      live = 'taking';
      const { operations } = await core((caller) => caller.operations.list({ site: 'a' }));
      const slow = operations.find((one) => one.kind === 'site.cancel-storage-move' && one.state === 'running');
      await expireLease(slow.id);
      await recover();
      ok(await core(async (caller) => finished(caller, await cancel(id))), 'the second cancel');
      ok(await moveTo(BACK), 'a new move back');
      live = await readJsonKey(folder, 'refs/live.json');
    };
    let slow;
    try {
      slow = await core(async (caller) => finished(caller, await cancel(id)));
    } finally {
      savedRefTestHooks.beforeRestore = undefined;
    }
    assert.notEqual(slow.state, 'succeeded');
    assert.equal((await storeOf(file(), 'a')).bucket, folder.bucket, 'the folder is the site storage');
    assert.deepEqual(await readJsonKey(folder, 'refs/live.json'), live, 'live is what the new move back wrote');
    const page = await core((caller) => caller.sites.status({ site: 'a' }));
    assert.equal(page.live.site_release, live.site_release);
  });

  test('a stalled delete of a taken-over cancel: no move onto it, no delete of ours, until drained', async () => {
    // The folder is the site's storage, the bucket of the first move its kept old copy (the tests before).
    Object.assign(deleteBounds, { timeoutMs: 1500 });
    Object.assign(drainBounds, { marginMs: 3000 });
    await core((caller) => previewAndPublish(caller, 'a', fixture.project.root));
    const kept = (await core((caller) => caller.sites.storageSummary({ site: 'a' }))).previous;
    const bucket = s3Config(kept.bucket);
    const failed = await moveTo(BACK, (phase) => {
      if (phase === 'final') throw new Error('injected after the final pass');
    });
    assert.equal(failed.state, 'failed');
    const { id } = await viewOf();

    // The first delete of the first cancel is signed and sent after its claim check; it stalls in transport.
    let release;
    const released = new Promise((resolve) => (release = resolve));
    let stalled = null;
    let sent;
    const inFlight = new Promise((resolve) => (sent = resolve));
    bucketDeleteTestHooks.beforeSend = async (key) => {
      if (stalled) return;
      stalled = key;
      sent();
      await released;
    };
    const first = core(async (caller) => finished(caller, await cancel(id))).catch((error) => error);
    await inFlight;
    const slow = (await core((caller) => caller.operations.list({ site: 'a' }))).operations.find(
      (one) => one.kind === 'site.cancel-storage-move' && one.state === 'running',
    );
    await expireLease(slow.id);
    await recover();

    const plan = await core((caller) => caller.sites.moveStoragePlan({ site: 'a', target: BACK }));
    const early = core((caller) =>
      caller.sites.moveStorage({ site: 'a', target: BACK, confirm: 'a', expect: plan.expect }),
    );
    assert.equal(await errorCode(early), 'STORAGE_MOVE_BUSY', 'no move onto storage still draining');

    const started = Date.now();
    ok(await core(async (caller) => finished(caller, await cancel(id))), 'the replacement cancel');
    assert.ok(Date.now() - started >= 3000, 'the replacement waited for the drain');
    ok(await moveTo(BACK), 'a new move back onto the old copy, once drained');
    assert.equal((await storeOf(file(), 'a')).bucket, kept.bucket, 'the bucket is the site storage');
    const live = await snapshotOf(bucket);
    assert.ok(stalled in live, 'the new move back wrote the stalled key again');

    release();
    await first;
    assert.deepEqual(await snapshotOf(bucket), live, 'the stalled delete never landed');
    assert.equal((await servedPage(bucket, 'a')).status, 200);
  });
});
