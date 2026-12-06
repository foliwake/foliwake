// Move back and the removal of the old copy (src/core/sites/storage/target.ts `previous`, previous.ts,
// remove-previous.ts, remove-handler.ts, src/operations/storage-move/saved-refs.ts, remove-previous.ts):
// site `a` moves from its folder to SeaweedFS, publishes there, then moves back onto the kept folder. A
// move back cancelled after its final pass leaves the old copy exactly as it was (its refs put back, what
// it added deleted, its site.json kept); run again it copies only what the old copy lacks, and the roles
// swap. The removal of the old copy: refused with the wrong confirmation, while a move is unfinished and
// for storage that names another site; a removal whose process dies goes on when asked again; it deletes
// every file, site.json last. A move back and a removal asked for at the same moment: one of them wins.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { drainBounds } from '../../dist/operations/storage-move/drain.js';
import { moveTestHooks } from '../../dist/operations/storage-move/run-types.js';
import { deleteBounds } from '../../dist/store/bucket-admin.js';
import { closeLocalStores, openStore } from '../../dist/store/index.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { deleteTestBucket } from '../store/helpers.js';
import { coreErrorOf } from './helpers.js';
import {
  finished,
  freshBucket,
  ok,
  previewAndPublish,
  readJsonKey,
  runChildUntilKilled,
  s3Config,
  s3Target,
  seaweed,
  servedPage,
  skipStore,
  snapshotOf,
  startMove,
  storeOf,
  twoLiveSites,
  withCore,
  withStateDb,
} from './storage-move-site.js';

const made = [];
let fixture;
const BACK = { kind: 'previous' };

describe('move back onto the old copy, and its removal', { skip: skipStore, timeout: 900_000 }, () => {
  before(async () => {
    fixture = await twoLiveSites(made);
    // A replacement removal waits out the last deletes of the one it replaces: short here.
    Object.assign(deleteBounds, { timeoutMs: 1000 });
    Object.assign(drainBounds, { marginMs: 1000 });
  });
  after(async () => {
    Object.assign(deleteBounds, { timeoutMs: 30_000 });
    Object.assign(drainBounds, { marginMs: 30_000 });
    moveTestHooks.atPhase = undefined;
    moveTestHooks.places = undefined;
    closeLocalStores();
    closeSiteStores();
    for (const bucket of made) await deleteTestBucket({ ...seaweed, bucket }).catch(() => {});
    await fixture?.project.cleanup();
  });

  const file = () => fixture.project.file;
  const core = (fn) => withCore(file(), fn);
  const summaryOf = (site) => core((caller) => caller.sites.storageSummary({ site }));
  const errorCode = async (promise) => (await coreErrorOf(promise)).coreError.code;

  async function moveTo(site, target, atPhase) {
    moveTestHooks.atPhase = atPhase;
    try {
      return await core(async (caller) => finished(caller, await startMove(caller, site, target)));
    } finally {
      moveTestHooks.atPhase = undefined;
    }
  }

  const previousStateOf = (move) =>
    withStateDb(file(), 'a', (db) => db.prepare('SELECT previous_state FROM storage_moves WHERE id = ?').get(move));

  let folder;
  let first;
  let bucket;

  test('a move keeps its old copy: shown, a move elsewhere refused, a move back planned', async () => {
    folder = await storeOf(file(), 'a');
    bucket = await freshBucket(made);
    first = ok(await moveTo('a', s3Target(bucket)), 'first move');
    const summary = await summaryOf('a');
    assert.deepEqual(
      [summary.previous.move, summary.previous.kind, summary.previous.state, summary.previous.keys],
      [first.result.move, 'local', 'kept', null],
    );
    assert.ok(summary.previous.folder && summary.previous.objects > 0);
    assert.equal(summary.moveUnavailable.code, 'STORAGE_PREVIOUS_KEPT');
    const elsewhere = await core((caller) => caller.sites.moveStoragePlan({ site: 'a', target: s3Target('other') }));
    assert.equal(elsewhere.problem.code, 'STORAGE_PREVIOUS_KEPT');
    const plan = await core((caller) => caller.sites.moveStoragePlan({ site: 'a', target: BACK }));
    assert.deepEqual([plan.ontoPrevious, plan.problem, plan.to.kind], [true, null, 'local']);
    const check = await core((caller) => caller.sites.checkStorageTarget({ site: 'a', target: BACK }));
    assert.deepEqual([check.ok, check.ownCopy, check.kind], [true, true, 'local'], JSON.stringify(check.steps));
  });

  test('a move back cancelled after its final pass leaves the old copy exactly as it was', async () => {
    await core((caller) => previewAndPublish(caller, 'a', fixture.project.root));
    const oldCopy = await snapshotOf(folder);
    const oldLive = await readJsonKey(folder, 'refs/live.json');
    const failed = await moveTo('a', BACK, (phase) => {
      if (phase === 'final') throw new Error('injected after the final pass');
    });
    assert.equal(failed.state, 'failed');
    assert.notDeepEqual(await readJsonKey(folder, 'refs/live.json'), oldLive, 'the final pass wrote the refs');
    const { move } = await core((caller) => caller.sites.storageMove({ site: 'a' }));
    const cancel = ok(
      await core(async (caller) =>
        finished(caller, await caller.sites.cancelStorageMove({ site: 'a', move: move.id })),
      ),
      'cancel',
    );
    assert.ok(cancel.result.refsRestored >= 1 && cancel.result.deleted > 0, JSON.stringify(cancel.result));
    assert.deepEqual(await snapshotOf(folder), oldCopy, 'the old copy is as it was');
    assert.equal((await readJsonKey(folder, 'site.json')).site, 'a', 'its site.json stays');
    assert.equal((await summaryOf('a')).previous.move, first.result.move, 'it is still the kept old copy');
  });

  test('move back copies only what the old copy lacks; the roles swap', async () => {
    const current = s3Config(bucket);
    const oldCopy = await snapshotOf(folder);
    const created = [];
    const putCreateOnly =
      (to) =>
      async (key, ...rest) => {
        const put = await to.store.putCreateOnly(key, ...rest);
        if (put.status === 'created') created.push(key);
        return put;
      };
    moveTestHooks.places = (from, to) => [from, { ...to, store: { ...to.store, putCreateOnly: putCreateOnly(to) } }];
    let back;
    try {
      back = ok(await moveTo('a', BACK), 'move back');
    } finally {
      moveTestHooks.places = undefined;
    }
    const there = await snapshotOf(current);
    assert.ok(created.length > 0, 'what the site published since is copied');
    assert.deepEqual(
      created.filter((key) => key in oldCopy),
      [],
      'nothing the old copy held is written again',
    );
    assert.ok(back.result.alreadyThere > 0 && back.result.copied < back.result.objects);
    assert.equal((await storeOf(file(), 'a')).bucket, folder.bucket, 'the site is on its folder again');
    const moved = await snapshotOf(folder);
    for (const [key, sha] of Object.entries(there)) assert.equal(moved[key], sha, key);
    const page = await servedPage(folder, 'a');
    assert.equal(page.status, 200);
    assert.deepEqual(page.bytes, (await servedPage(current, 'a')).bytes);

    const summary = await summaryOf('a');
    assert.deepEqual(
      [summary.kind, summary.previous.move, summary.previous.bucket],
      ['local', back.result.move, bucket],
    );
    assert.equal((await previousStateOf(first.result.move)).previous_state, null, 'the first old copy is the site');
  });

  test('removal: refusals, a foreign site.json, a crash while deleting, then every file goes', async () => {
    const plan = await core((caller) => caller.sites.removePreviousStoragePlan({ site: 'a' }));
    assert.deepEqual([plan.previous.bucket, plan.problem, plan.keys], [bucket, null, { keyId: 'set', secret: 'set' }]);
    const previous = plan.previous.move;
    const remove = (input) => core((caller) => caller.sites.removePreviousStorage({ site: 'a', ...input }));
    assert.equal(await errorCode(remove({ confirm: 'b', previous })), 'STORAGE_REMOVE_CONFIRMATION_MISMATCH');
    assert.equal(await errorCode(remove({ confirm: 'a', previous: first.result.move })), 'STORAGE_NO_PREVIOUS');

    // site.json naming another site: nothing is deleted, the copy stays kept.
    const config = s3Config(bucket);
    const store = openStore(config);
    const own = await store.get('site.json');
    const foreign = Buffer.from(JSON.stringify({ ...JSON.parse(own.body.toString('utf8')), site: 'b' }));
    await store.putIfMatch('site.json', foreign, own.token, 'application/json');
    const before = await snapshotOf(config);
    assert.equal(
      (await core((caller) => caller.sites.removePreviousStoragePlan({ site: 'a' }))).problem.code,
      'STORAGE_PREVIOUS_FOREIGN',
    );
    assert.equal(await errorCode(remove({ confirm: 'a', previous })), 'STORAGE_PREVIOUS_FOREIGN');
    assert.deepEqual(await snapshotOf(config), before);
    const now = await store.get('site.json');
    await store.putIfMatch('site.json', own.body, now.token, 'application/json');

    // Its process dies while it deletes; asked for again with no recovery run first, the dead one is settled.
    const dead = await runChildUntilKilled(file(), 'remove', { site: 'a', confirm: 'a', previous }, 'remove-delete');
    const between = await summaryOf('a');
    assert.deepEqual([between.previous.state, between.moveUnavailable.code], ['removing', 'STORAGE_PREVIOUS_KEPT']);
    const back = core((caller) => caller.sites.moveStoragePlan({ site: 'a', target: BACK }));
    assert.equal(await errorCode(back), 'STORAGE_NO_PREVIOUS', 'no move back onto a copy being removed');

    const done = ok(
      await core(async (caller) => finished(caller, await remove({ confirm: 'a', previous }))),
      'removal',
    );
    assert.equal(done.kind, 'site.remove-old-storage');
    const settled = await core((caller) => caller.operations.get({ site: 'a', id: dead }));
    assert.deepEqual([settled.state, settled.error.code], ['failed', 'STORAGE_REMOVE_INTERRUPTED']);
    const { operations } = await core((caller) => caller.operations.list({ site: 'a' }));
    const unfinished = operations.filter((operation) => ['queued', 'running'].includes(operation.state));
    assert.deepEqual(unfinished, [], 'no dead work left running');
    assert.ok(done.result.deleted > 0);
    assert.deepEqual(await snapshotOf(config), {}, 'every file is gone');
    assert.equal(await readJsonKey(config, 'site.json'), null, 'site.json too');
    const summary = await summaryOf('a');
    assert.deepEqual([summary.previous, summary.canMove], [null, true]);
    assert.equal((await remove({ confirm: 'a', previous })).id, done.id, 'a retry answers the same operation');
    assert.ok(!JSON.stringify(done).includes(bucket), 'the operation row names no bucket');
  });

  test('its process dies after the removal was recorded: it succeeded; a retry answers that', async () => {
    ok(await moveTo('a', s3Target(await freshBucket(made))), 'a move to keep an old copy');
    const { previous } = await summaryOf('a');
    const input = { site: 'a', confirm: 'a', previous: previous.move };
    const dead = await runChildUntilKilled(file(), 'remove', input, 'remove-ended');
    assert.equal((await summaryOf('a')).previous, null, 'the removal was recorded');
    const recovery = await core((caller) => caller.operations.recover({ site: 'a', waitMs: null }));
    const settled = recovery.operations.find((operation) => operation.id === dead);
    assert.equal(settled.state, 'succeeded', JSON.stringify(settled.error));
    assert.ok(settled.result.deleted > 0);
    const retried = await core((caller) => caller.sites.removePreviousStorage(input));
    assert.deepEqual([retried.id, retried.state], [dead, 'succeeded']);
  });

  test('a move back and a removal at the same moment: one of them wins', async () => {
    const other = await freshBucket(made);
    ok(await moveTo('a', s3Target(other)), 'a move to keep an old copy');
    const { previous } = await summaryOf('a');
    const plan = await core((caller) => caller.sites.moveStoragePlan({ site: 'a', target: BACK }));
    const [back, removal] = await Promise.allSettled([
      core((caller) => caller.sites.moveStorage({ site: 'a', target: BACK, confirm: 'a', expect: plan.expect })),
      core((caller) => caller.sites.removePreviousStorage({ site: 'a', confirm: 'a', previous: previous.move })),
    ]);
    const won = [back, removal].filter((one) => one.status === 'fulfilled');
    const codes = [back, removal].map((one) => one.reason?.coreError?.code);
    assert.equal(won.length, 1, JSON.stringify(codes));
    const lost = codes.find(Boolean);
    assert.ok(['STORAGE_MOVING', 'STORAGE_NO_PREVIOUS'].includes(lost), lost);
    ok(await core((caller) => finished(caller, won[0].value)), 'the winner');
  });
});
