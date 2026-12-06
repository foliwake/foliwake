// The cancel of a storage move (src/core/sites/storage/cancel.ts, cancel-handler.ts, side-admission.ts,
// src/operations/storage-move/cancel.ts): who may; a stopped move cancelled leaves the new storage as it
// was (no file, no site.json) and the old one untouched; a failed move cancelled after its fence gets its
// state binding back and the site publishes again; refused while the move runs and after its commit;
// a cancel and a resume at the same moment (one wins); a crash between the cancel's record and its operation;
// a cancel whose process dies while it deletes (cancelled again, the dead one is settled without a recovery
// run first), and one that dies after its end was recorded (it succeeded); a cancel that recovery took from
// its slow operation; and a target whose site.json names another site (nothing restored or deleted).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { createCaller } from '../../dist/core/index.js';
import { sideAdmissionTestHooks } from '../../dist/core/sites/storage/side-admission.js';
import { deleteTestHooks } from '../../dist/operations/storage-move/cancel.js';
import { drainBounds } from '../../dist/operations/storage-move/drain.js';
import { deleteBounds } from '../../dist/store/bucket-admin.js';
import { moveTestHooks } from '../../dist/operations/storage-move/run-types.js';
import { readStateBinding } from '../../dist/sites/binding-records.js';
import { closeLocalStores, openStore } from '../../dist/store/index.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { deleteTestBucket } from '../store/helpers.js';
import { asRole, coreErrorOf, fakeRuntime, memberOf } from './helpers.js';
import {
  KEY_VALUES,
  finished,
  forgetKeptCopy,
  freshBucket,
  ok,
  previewAndPublish,
  readJsonKey,
  runChildUntilKilled,
  s3Config,
  s3Target,
  seaweed,
  skipStore,
  snapshotOf,
  startMove,
  storeOf,
  twoLiveSites,
  withCore,
  withStateDb,
} from './storage-move-site.js';

describe('who may cancel a move or remove an old copy', () => {
  const { runtime } = fakeRuntime({ org: 'acme' });
  const move = `sm_${'0'.repeat(32)}`;
  const calls = {
    cancelStorageMove: (core) => core.sites.cancelStorageMove({ site: 'acme', move }),
    removePreviousStoragePlan: (core) => core.sites.removePreviousStoragePlan({ site: 'acme' }),
    removePreviousStorage: (core) =>
      core.sites.removePreviousStorage({ site: 'acme', confirm: 'acme', previous: move }),
  };
  for (const [name, call] of Object.entries(calls)) {
    const title =
      `${name}: another organisation FORBIDDEN, no grant UNAUTHORIZED, a developer ROLE_FORBIDS, ` +
      'an organisation admin INSTALLATION_REQUIRED';
    test(title, async () => {
      const as = (grant) => call(createCaller(runtime, { grant }));
      assert.equal((await coreErrorOf(as(memberOf('other-org')))).coreError.code, 'FORBIDDEN');
      assert.equal((await coreErrorOf(as(null))).coreError.code, 'UNAUTHORIZED');
      assert.equal((await coreErrorOf(as(asRole('acme', 'developer')))).coreError.code, 'ROLE_FORBIDS');
      assert.equal((await coreErrorOf(as(asRole('acme', 'admin')))).coreError.code, 'INSTALLATION_REQUIRED');
    });
  }
});

const made = [];
let fixture;

describe('cancel of a storage move', { skip: skipStore, timeout: 900_000 }, () => {
  before(async () => {
    fixture = await twoLiveSites(made);
    // A replacement cancel waits out the last deletes of the one it replaces: short here.
    Object.assign(deleteBounds, { timeoutMs: 1000 });
    Object.assign(drainBounds, { marginMs: 1000 });
  });
  after(async () => {
    Object.assign(deleteBounds, { timeoutMs: 30_000 });
    Object.assign(drainBounds, { marginMs: 30_000 });
    moveTestHooks.atPhase = undefined;
    deleteTestHooks.beforeBatch = undefined;
    sideAdmissionTestHooks.afterDecide = undefined;
    closeLocalStores();
    closeSiteStores();
    for (const bucket of made) await deleteTestBucket({ ...seaweed, bucket }).catch(() => {});
    await fixture?.project.cleanup();
  });

  const file = () => fixture.project.file;
  const core = (fn) => withCore(file(), fn);
  const viewOf = async (site) => (await core((caller) => caller.sites.storageMove({ site }))).move;

  /** Starts a move of `site` to a fresh bucket; `atPhase` runs at each phase (it may stop or fail the run). */
  async function moveWith(site, atPhase) {
    const bucket = await freshBucket(made);
    moveTestHooks.atPhase = atPhase;
    try {
      const run = await core(async (caller) => finished(caller, await startMove(caller, site, s3Target(bucket))));
      return { bucket, run, move: await viewOf(site) };
    } finally {
      moveTestHooks.atPhase = undefined;
    }
  }

  /** Stops the running move of `site` (from inside its run). */
  const stopRunning = (site) =>
    core(async (caller) => {
      const { move } = await caller.sites.storageMove({ site });
      await caller.sites.stopStorageMove({ site, move: move.id });
    });

  const fail = (at) => (phase) => {
    if (phase === at) throw new Error(`injected at ${phase}`);
  };

  const cancelOf = (site, move) => core((caller) => caller.sites.cancelStorageMove({ site, move }));

  test('stopped, then cancelled: the new storage empty again, the old one untouched; a retry', async () => {
    const from = await storeOf(file(), 'a');
    const before = await snapshotOf(from);
    const { bucket, run, move } = await moveWith('a', async (phase) => {
      if (phase === 'verified') await stopRunning('a');
    });
    assert.equal(run.state, 'cancelled', JSON.stringify(run.error));
    assert.deepEqual([move.state, move.can.cancel], ['stopped', true]);
    assert.ok(Object.keys(await snapshotOf(s3Config(bucket))).length > 0, 'the stopped move copied files');

    const accepted = await cancelOf('a', move.id);
    const done = ok(await core((caller) => finished(caller, accepted)), 'cancel');
    assert.equal(done.kind, 'site.cancel-storage-move');
    assert.equal(done.result.bindingRestored, false);
    assert.ok(done.result.deleted > 0);
    assert.deepEqual(await snapshotOf(s3Config(bucket)), {}, 'nothing of the move is left');
    assert.equal(await readJsonKey(s3Config(bucket), 'site.json'), null, "the move's site.json is gone");
    assert.deepEqual(await snapshotOf(from), before, 'the old storage is untouched');

    const after = await viewOf('a');
    assert.deepEqual([after.state, after.operation, after.can], ['cancelled', done.id, cancelNone]);
    assert.equal((await cancelOf('a', move.id)).id, done.id, 'a retry answers the same operation');
    const summary = await core((caller) => caller.sites.storageSummary({ site: 'a' }));
    assert.deepEqual([summary.canMove, summary.previous], [true, null]);
    const again = await core((caller) => caller.sites.checkStorageTarget({ site: 'a', target: s3Target(bucket) }));
    assert.deepEqual([again.ok, again.ownCopy], [true, false], 'the bucket is empty, as before the move');
    for (const value of [bucket, ...KEY_VALUES]) assert.ok(!JSON.stringify(done).includes(value));
  });

  test('refused while the move runs, and after its commit (the move is resumed instead)', async () => {
    let running = null;
    const { run, move } = await moveWith('a', async (phase) => {
      if (phase === 'copied') {
        const { move: now } = await core((caller) => caller.sites.storageMove({ site: 'a' }));
        running = (await coreErrorOf(cancelOf('a', now.id))).coreError.code;
      }
      fail('committed')(phase);
    });
    assert.equal(running, 'STORAGE_MOVE_NOT_CANCELLABLE');
    assert.equal(run.state, 'failed');
    assert.deepEqual([move.state, move.serving, move.can.cancel, move.can.resume], ['failed', 'to', false, true]);
    assert.equal((await coreErrorOf(cancelOf('a', move.id))).coreError.code, 'STORAGE_MOVE_NOT_CANCELLABLE');
    const resumed = await core(async (caller) =>
      finished(caller, await caller.sites.resumeStorageMove({ site: 'a', move: move.id })),
    );
    ok(resumed, 'resume');
    await forgetKeptCopy(file(), 'a');
  });

  test('failed after its fence, then cancelled: the state binding is back and the site publishes again', async () => {
    const from = await storeOf(file(), 'a');
    const fromTarget = `${from.endpoint}/${from.bucket}`;
    const { bucket, run, move } = await moveWith('a', fail('fenced'));
    assert.equal(run.state, 'failed');
    const { stateDir } = await core((_caller, runtime) => runtime.siteSettings('a'));
    assert.equal((await readStateBinding(stateDir)).storage_target, `${seaweed.endpoint}/${bucket}`, 'fenced');
    assert.equal(move.can.cancel, true);

    const done = ok(await core(async (caller) => finished(caller, await cancelOf('a', move.id))), 'cancel');
    assert.equal(done.result.bindingRestored, true);
    assert.equal((await readStateBinding(stateDir)).storage_target, fromTarget, 'the binding names the storage');
    assert.deepEqual(await snapshotOf(s3Config(bucket)), {});
    const release = await core((caller) => previewAndPublish(caller, 'a', fixture.project.root));
    assert.equal((await readJsonKey(from, 'refs/live.json')).site_release, release, 'publishing goes on');
  });

  test('a cancel and a resume at the same moment: one of them wins', async () => {
    const { move } = await moveWith('a', async (phase) => {
      if (phase === 'copied') await stopRunning('a');
    });
    const [cancel, resume] = await Promise.allSettled([
      cancelOf('a', move.id),
      core((caller) => caller.sites.resumeStorageMove({ site: 'a', move: move.id })),
    ]);
    const won = [cancel, resume].filter((one) => one.status === 'fulfilled');
    assert.equal(won.length, 1, JSON.stringify([cancel, resume].map((one) => one.reason?.coreError?.code)));
    const lost = [cancel, resume].find((one) => one.status === 'rejected').reason.coreError.code;
    assert.ok(['STORAGE_MOVE_NOT_CANCELLABLE', 'STORAGE_MOVE_NOT_RESUMABLE'].includes(lost), lost);
    ok(await core((caller) => finished(caller, won[0].value)), 'the winner');
    const after = await viewOf('a');
    assert.equal(after.state, cancel.status === 'fulfilled' ? 'cancelled' : 'done');
    if (after.state === 'done') await forgetKeptCopy(file(), 'a');
  });

  test('the cancel recorded, its operation not submitted (a crash): cancelled again, one operation', async () => {
    const { bucket, move } = await moveWith('a', async (phase) => {
      if (phase === 'copied') await stopRunning('a');
    });
    sideAdmissionTestHooks.afterDecide = async () => {
      sideAdmissionTestHooks.afterDecide = undefined;
      throw new Error('injected between the record and the submission');
    };
    const cancelsBefore = (await cancelOperations('a')).length;
    await assert.rejects(cancelOf('a', move.id));
    const between = await viewOf('a');
    assert.deepEqual([between.state, between.can.cancel], ['cancelling', true]);
    assert.equal(
      (await coreErrorOf(core((caller) => caller.sites.resumeStorageMove({ site: 'a', move: move.id })))).coreError
        .code,
      'STORAGE_MOVE_NOT_RESUMABLE',
    );
    ok(await core(async (caller) => finished(caller, await cancelOf('a', move.id))), 'cancel');
    const cancels = await cancelOperations('a');
    assert.equal(cancels.length, cancelsBefore + 1, 'the reserved admission was submitted once');
    assert.deepEqual(await snapshotOf(s3Config(bucket)), {});
  });

  test('its process dies while it deletes: cancelled again, no recovery first, the dead one settled', async () => {
    const { bucket, move } = await moveWith('a', async (phase) => {
      if (phase === 'verified') await stopRunning('a');
    });
    const dead = await runChildUntilKilled(file(), 'cancel', { site: 'a', move: move.id }, 'cancel-delete');
    const between = await viewOf('a');
    assert.deepEqual([between.state, between.can.cancel], ['cancelling', true]);
    const done = ok(await core(async (caller) => finished(caller, await cancelOf('a', move.id))), 'cancel again');
    assert.notEqual(done.id, dead);
    const settled = await core((caller) => caller.operations.get({ site: 'a', id: dead }));
    assert.deepEqual([settled.state, settled.error.code], ['failed', 'STORAGE_CANCEL_INTERRUPTED']);
    const { operations } = await core((caller) => caller.operations.list({ site: 'a' }));
    assert.deepEqual(
      operations.filter((operation) => ['queued', 'running'].includes(operation.state)),
      [],
      'no dead work left running',
    );
    assert.deepEqual(await snapshotOf(s3Config(bucket)), {});
  });

  test('its process dies after the cancel was recorded: recovery says it succeeded; a retry answers that', async () => {
    const { bucket, move } = await moveWith('a', async (phase) => {
      if (phase === 'verified') await stopRunning('a');
    });
    const dead = await runChildUntilKilled(file(), 'cancel', { site: 'a', move: move.id }, 'cancel-ended');
    assert.equal((await viewOf('a')).state, 'cancelled');
    const recovery = await core((caller) => caller.operations.recover({ site: 'a', waitMs: null }));
    const settled = recovery.operations.find((operation) => operation.id === dead);
    assert.equal(settled.state, 'succeeded', JSON.stringify(settled.error));
    assert.ok(settled.result.deleted > 0);
    const retried = await cancelOf('a', move.id);
    assert.deepEqual([retried.id, retried.state], [dead, 'succeeded']);
    assert.deepEqual(await snapshotOf(s3Config(bucket)), {});
  });

  test('a target whose site.json names another site: nothing is restored or deleted', async () => {
    const { bucket, move } = await moveWith('a', async (phase) => {
      if (phase === 'verified') await stopRunning('a');
    });
    const config = s3Config(bucket);
    const before = await snapshotOf(config);
    const own = await readSiteJson(config);
    await writeSiteJson(config, { ...own.record, site: 'b' });
    assert.equal((await coreErrorOf(cancelOf('a', move.id))).coreError.code, 'STORAGE_TARGET_FOREIGN');
    assert.equal((await viewOf('a')).state, 'stopped', 'refused before it started');

    // Taken over between the acceptance and the work: the work refuses too, before any delete.
    await writeSiteJson(config, own.record);
    sideAdmissionTestHooks.afterDecide = async () => {
      sideAdmissionTestHooks.afterDecide = undefined;
      await writeSiteJson(config, { ...own.record, site: 'b' });
    };
    const refused = await core(async (caller) => finished(caller, await cancelOf('a', move.id)));
    assert.deepEqual([refused.state, refused.error.code], ['failed', 'STORAGE_TARGET_FOREIGN']);
    assert.deepEqual(await snapshotOf(config), before, 'every file is still there');
    assert.equal((await readSiteJson(config)).record.site, 'b', 'its site.json too');

    await writeSiteJson(config, own.record);
    ok(await core(async (caller) => finished(caller, await cancelOf('a', move.id))), 'cancel once it is ours');
    assert.deepEqual(await snapshotOf(config), {});
  });

  test('a cancel recovery took from its slow operation: the slow one deletes nothing more', async () => {
    const { bucket, move } = await moveWith('a', async (phase) => {
      if (phase === 'verified') await stopRunning('a');
    });
    let second = null;
    deleteTestHooks.beforeBatch = async () => {
      if (second) return;
      second = 'taking';
      const [slow] = await cancelOperations('a');
      await expireLease('a', slow.id);
      await core((caller) => caller.operations.recover({ site: 'a', waitMs: null }));
      second = ok(await core(async (caller) => finished(caller, await cancelOf('a', move.id))), 'second cancel');
    };
    let slow;
    try {
      slow = await core(async (caller) => finished(caller, await cancelOf('a', move.id)));
    } finally {
      deleteTestHooks.beforeBatch = undefined;
    }
    assert.equal(slow.state, 'failed');
    assert.equal(slow.error.code, 'STORAGE_CANCEL_INTERRUPTED', 'recovery settled it; its work stopped');
    assert.notEqual(second.id, slow.id);
    assert.equal((await viewOf('a')).state, 'cancelled');
    assert.deepEqual(await snapshotOf(s3Config(bucket)), {});
  });

  const cancelNone = { stop: false, resume: false, cancel: false };

  /** The site's cancel operations, newest first. */
  async function cancelOperations(site) {
    const { operations } = await core((caller) => caller.operations.list({ site }));
    return operations.filter((operation) => operation.kind === 'site.cancel-storage-move');
  }

  async function readSiteJson(config) {
    const got = await openStore(config).get('site.json');
    return { record: JSON.parse(got.body.toString('utf8')), token: got.token };
  }

  /** Replaces the bucket's site.json (a bucket another site took over). */
  async function writeSiteJson(config, record) {
    const { token } = await readSiteJson(config);
    const body = Buffer.from(JSON.stringify(record));
    await openStore(config).putIfMatch('site.json', body, token, 'application/json');
  }

  /** Makes the operation's lease run out, as when its process stalls or dies. */
  const expireLease = (site, id) =>
    withStateDb(file(), site, (db) => db.prepare('UPDATE core_operations SET lease_until = 0 WHERE id = ?').run(id));
});
