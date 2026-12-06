// Races around a move back onto the kept old copy (src/core/sites/storage/cancel-handler.ts, move-ports.ts,
// src/operations/storage-move/move-runs.ts, saved-refs.ts, ref-writes.ts):
//   - a move back whose run recovery settled while its process still works, then cancelled: the run can no
//     longer bring the cancelled move back, and the old copy stays as it was;
//   - a cancel that loses its claim while it puts the old copy's refs back, after which another cancel ends,
//     and a new move back makes the old copy the site's storage: the slow cancel never writes the live refs;
//   - a cancel whose delete passed its claim check and stalled before it was sent when recovery took it: no
//     move goes onto that storage, and the replacement deletes nothing there, until the delete can no longer
//     be sent; then the new move back's files stay;
//   - a cancel whose batch of deletes fails fast on one request while another is still in flight: it answers
//     once both settled, the storage drains, and the new move back's files stay.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { drainBounds, drainingOnto } from '../../dist/operations/storage-move/drain.js';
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
    // A cancel that recovery took drains its storage first: short here (the later cases set their own).
    Object.assign(deleteBounds, { timeoutMs: 1000 });
    Object.assign(drainBounds, { marginMs: 1000 });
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
  /** Waits until no storage of site `a` drains any more (the deletes of a stopped cancel can't land). */
  async function drained() {
    const sql = 'SELECT DISTINCT drain_target AS target FROM storage_moves WHERE drain_target IS NOT NULL';
    const draining = () =>
      withStateDb(file(), 'a', (db) =>
        db
          .prepare(sql)
          .all()
          .some(({ target }) => drainingOnto(db, 'a', target)),
      );
    while (await draining()) await new Promise((resolve) => setTimeout(resolve, 250));
  }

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

    // The first delete of the first cancel passes its claim check and is signed, then stalls before it is sent
    // (in the client): it shows that a request not sent by the deadline is never sent. A request the service
    // took and applies late is storage-move-drain-receiver.test.js.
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

  test('a delete batch that fails fast while a sibling is in flight: drained, nothing live deleted', async () => {
    // The bucket is the site's storage, the folder its kept old copy (the test before): back to the folder.
    Object.assign(deleteBounds, { timeoutMs: 10_000 });
    Object.assign(drainBounds, { marginMs: 1000 });
    bucketDeleteTestHooks.beforeSend = undefined;
    // The first cancel of the case before ended failing after its deletes: its storage drains first.
    await drained();
    ok(await moveTo(BACK), 'back to the folder; the bucket is kept');
    await core((caller) => previewAndPublish(caller, 'a', fixture.project.root));
    const kept = (await core((caller) => caller.sites.storageSummary({ site: 'a' }))).previous;
    const bucket = s3Config(kept.bucket);
    const failed = await moveTo(BACK, (phase) => {
      if (phase === 'final') throw new Error('injected after the final pass');
    });
    assert.equal(failed.state, 'failed');
    const { id } = await viewOf();

    // In the first batch, one request fails at once; its sibling is held until the new move back is live (or
    // 8 s, under the 10 s deadline).
    let release;
    const released = new Promise((resolve) => (release = resolve));
    const seen = [];
    bucketDeleteTestHooks.beforeSend = async (key) => {
      seen.push(key);
      if (seen.length === 1) throw new Error('injected: the service answered 500');
      if (seen.length === 2) await Promise.race([released, new Promise((resolve) => setTimeout(resolve, 8000))]);
    };
    let first;
    try {
      first = await core(async (caller) => finished(caller, await cancel(id)));
    } finally {
      bucketDeleteTestHooks.beforeSend = undefined;
    }
    assert.equal(first.state, 'failed');
    const plan = await core((caller) => caller.sites.moveStoragePlan({ site: 'a', target: BACK }));
    const early = core((caller) =>
      caller.sites.moveStorage({ site: 'a', target: BACK, confirm: 'a', expect: plan.expect }),
    );
    assert.equal(await errorCode(early), 'STORAGE_MOVE_BUSY', 'the failed cancel drains first');

    ok(await core(async (caller) => finished(caller, await cancel(id))), 'the cancel again');
    ok(await moveTo(BACK), 'a new move back onto the old copy');
    const live = await snapshotOf(bucket);
    release();
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(await snapshotOf(bucket), live, 'no delete of the failed batch landed later');
    assert.equal((await servedPage(bucket, 'a')).status, 200);
  });
});
