// A storage move of a site with a media catalog, whole (docs/contracts/media-catalog.md §2.4): real sites, `a` on a
// local folder and `b` on the local SeaweedFS. The catalog goes with the site and on from there, also in a server that
// ran all the while; a process killed at each step of a move is followed by a run that ends it; a storage that held the
// catalog, cancelled or left, is refused to every site; a cancel gives a fenced site back its storage without the new
// one; receipts move with their bytes; and a reset stays refused.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, test } from 'node:test';

import { EPOCH_KEY, USED_KEY } from '../../dist/catalog/index.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createCaller, createOperatorCaller } from '../../dist/core/index.js';
import { moveAcceptTestHooks } from '../../dist/core/sites/storage/move.js';
import { moveTestHooks } from '../../dist/operations/storage-move/run-types.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { bucketAdmin } from '../../dist/store/bucket-admin.js';
import { closeLocalStores, openStore } from '../../dist/store/index.js';
import { catalogOf, createPicture, recordAt, request } from '../catalog/journal-helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import { catalogSiteOf, freshCatalog, scopeOf } from './catalog-write-site.js';
import { coreErrorOf } from './helpers.js';
import { grantOf, newRequest } from './media-site.js';
import {
  finished,
  freshBucket,
  ok,
  readJsonKey,
  runChildUntilKilled,
  s3Config,
  s3Target,
  seaweed,
  skipStore,
  startMove,
  storeOf,
  twoLiveSites,
  withCore,
  withStateDb,
} from './storage-move-site.js';

const BACK = { kind: 'previous' };
const PREFIX = 'catalog/v1/';
const made = [];
const fixtures = [];

before(async () => {
  if (skipStore) return;
  for (let n = 0; n < 3; n += 1) fixtures.push(await twoLiveSites(made));
});
after(async () => {
  moveTestHooks.atPhase = undefined;
  closeLocalStores();
  closeSiteStores();
  for (const bucket of made) await deleteTestBucket({ ...seaweed, bucket }).catch(() => {});
  for (const fixture of fixtures) await fixture.project.cleanup();
});

/** Saves a picture at `path` in the site's catalog, by a process of its own with the settings read now. */
async function save(file, id, path) {
  const site = await catalogSiteOf(file, id);
  const asked = request([createPicture(scopeOf(site), path)]);
  return freshCatalog(site).write((writer) => writer.commit(asked));
}

/** The pictures of the site's catalog, read by a server with an empty disk: it knows the site's entry, no state. */
async function pathsNow(file, id) {
  const site = await catalogSiteOf(file, id);
  const { state } = await catalogOf(site.store, scopeOf(site)).read();
  return Object.values(state.items)
    .map(({ path }) => path)
    .sort();
}

async function keysOf(config, prefix = '') {
  const keys = [];
  for await (const page of bucketAdmin(config).list({ prefix })) keys.push(...page.map(({ key }) => key));
  return keys;
}

/** Moves the site, with `atPhase` told of each step. */
async function move(file, id, target, atPhase) {
  moveTestHooks.atPhase = atPhase;
  try {
    return await withCore(file, async (core) => finished(core, await startMove(core, id, target)));
  } finally {
    moveTestHooks.atPhase = undefined;
  }
}
const lastMove = (file, id) => withCore(file, async (core) => (await core.sites.storageMove({ site: id })).move);
const cancel = (file, id) =>
  withCore(file, async (core) => {
    const { move: run } = await core.sites.storageMove({ site: id });
    return finished(core, await core.sites.cancelStorageMove({ site: id, move: run.id }));
  });
const removeOld = (file, id) =>
  withCore(file, async (core) => {
    const { previous } = await core.sites.removePreviousStoragePlan({ site: id });
    const asked = { site: id, confirm: id, previous: previous.move };
    return finished(core, await core.sites.removePreviousStorage(asked));
  });
const failAt = (phase) => (reached) => {
  if (reached === phase) throw new Error(`test: the run fails at ${phase}`);
};

describe('a storage move of a site with a media catalog', { skip: skipStore, timeout: 1_500_000 }, () => {
  for (const id of ['a', 'b']) {
    test(`site ${id}: a server that runs all the while goes on with the catalog, move after move`, async () => {
      const { file } = fixtures[0].project;
      await save(file, id, 'before/one');
      const runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
      const { media } = createCaller(runtime, { grant: grantOf('author') });
      const core = createOperatorCaller(runtime);
      const rename = async (item, title) => {
        const { rev } = await media.get({ site: id, item });
        return media.edit({ site: id, request: newRequest(), item, rev, title });
      };
      const runs = async (target) => ok(await finished(core, await startMove(core, id, target)), 'move');
      try {
        await rename('before/one', 'Before');
        const fresh = async () => s3Target(await freshBucket(made));
        let title = 'Before';
        for (const [turn, target] of [await fresh(), await fresh()].entries()) {
          await runs(target);
          await assert.rejects(startMove(core, id, BACK), /STORAGE_TARGET_USED/);
          await removeOld(file, id);
          assert.equal((await media.get({ site: id, item: 'before/one' })).title, title);
          title = `After move ${turn + 1}`;
          const { item } = await rename('before/one', title);
          assert.deepEqual([item.title, item.rev], [title, turn + 3]);
        }
        assert.equal((await media.list({ site: id })).total, 1);
      } finally {
        await closeCore(runtime);
      }
      const root = await recordAt((await catalogSiteOf(file, id)).store, EPOCH_KEY);
      assert.equal(root.tip.seq, 3 + 2 * 2, 'an opening, a picture, a title; for each move an epoch and a title');
    });
  }

  // Each run is killed at its step, and the next one goes on: what holds in between is in the table of the contract.
  const STEPS = ['bound', 'copied', 'verified', 'converged', 'opened', 'final', 'rebound', 'fenced'];
  // (A run after "entry-committed" goes on with the sweep; one that dies at "committed" is the same to the next one.)
  const DONE = ['entry-committed', 'swept'];

  test('killed at every step: the site keeps one catalog, and no saved change is lost', async () => {
    const { file } = fixtures[1].project;
    const from = await storeOf(file, 'a');
    await save(file, 'a', 'start');
    const saved = ['start'];
    const bucket = await freshBucket(made);
    const target = s3Target(bucket);
    const plan = await withCore(file, (core) => core.sites.moveStoragePlan({ site: 'a', target }));
    assert.equal(plan.problem, null);
    let asked = { mode: 'start', input: { site: 'a', target, confirm: 'a', expect: plan.expect } };
    for (const step of [...STEPS, ...DONE]) {
      await runChildUntilKilled(file, asked.mode, asked.input, step);
      await withCore(file, (core) => core.operations.recover({ site: 'a', waitMs: null }));
      const { id } = await lastMove(file, 'a');
      asked = { mode: 'resume', input: { site: 'a', move: id } };
      assert.equal((await storeOf(file, 'a')).bucket, DONE.includes(step) ? bucket : from.bucket, step);
      const isFenced = STEPS.indexOf(step) >= STEPS.indexOf('rebound');
      if (isFenced && !DONE.includes(step)) {
        await assert.rejects(save(file, 'a', `at/${step}`), { code: 'STORAGE_MOVED' }, step);
      } else {
        assert.equal((await save(file, 'a', `at/${step}`)).result, 'applied', step);
        saved.push(`at/${step}`);
      }
      const root = await readJsonKey(s3Config(bucket), EPOCH_KEY);
      if (STEPS.indexOf(step) < STEPS.indexOf('opened') && !DONE.includes(step)) assert.equal(root, null, step);
      assert.deepEqual(await pathsNow(file, 'a'), [...saved].sort(), step);
    }
    const resumed = withCore(file, async (core) => finished(core, await core.sites.resumeStorageMove(asked.input)));
    ok(await resumed, 'last resume');
    await save(file, 'a', 'end');
    assert.deepEqual(await pathsNow(file, 'a'), [...saved, 'end'].sort());
    const [old, now] = [await readJsonKey(from, EPOCH_KEY), await readJsonKey(s3Config(bucket), EPOCH_KEY)];
    assert.deepEqual([now.previous, now.opening.seq], [old.epoch, old.tip.seq + 1], 'one epoch was opened after it');
  });

  /** What the target check of `site` says of a storage's contents. */
  const emptyStep = (file, site, target) =>
    withCore(file, async (core) => {
      const { steps } = await core.sites.checkStorageTarget({ site, target });
      return steps.find(({ id }) => id === 'empty').code;
    });

  test('cancelled after its epoch was opened: the site goes on where it was, and nobody may go there again', async () => {
    const { file } = fixtures[2].project;
    const from = await storeOf(file, 'a');
    await save(file, 'a', 'one');
    const target = s3Target(await freshBucket(made));
    assert.equal((await move(file, 'a', target, failAt('fenced'))).state, 'failed');
    await assert.rejects(save(file, 'a', 'refused'), { code: 'STORAGE_MOVED' });
    const { result } = ok(await cancel(file, 'a'), 'cancel');
    assert.deepEqual([result.bindingRestored, result.destinationLeft], [true, false]);
    assert.deepEqual(await storeOf(file, 'a'), from);
    const left = await keysOf(s3Config(target.bucket));
    assert.ok(left.includes(USED_KEY) && left.every((key) => key.startsWith(PREFIX)), 'only the catalog is left there');
    await save(file, 'a', 'two');
    for (const site of ['a', 'b']) assert.equal(await emptyStep(file, site, target), 'STORAGE_TARGET_USED', site);
    const plan = await withCore(file, (core) => core.sites.moveStoragePlan({ site: 'a', target }));
    assert.equal(plan.problem.code, 'STORAGE_TARGET_USED');
    ok(await move(file, 'a', s3Target(await freshBucket(made))), 'a move to new storage');
    await save(file, 'a', 'three');
    assert.deepEqual(await pathsNow(file, 'a'), ['one', 'three', 'two']);
  });

  test('an old copy removed leaves its catalog, and its storage takes no site again', async () => {
    const { file } = fixtures[2].project;
    await save(file, 'b', 'here');
    const from = await storeOf(file, 'b');
    ok(await move(file, 'b', s3Target(await freshBucket(made))), 'move');
    ok(await removeOld(file, 'b'), 'removal');
    const left = await keysOf(from);
    assert.ok(left.length > 0 && left.every((key) => key.startsWith(PREFIX)));
    const target = s3Target(from.bucket);
    for (const site of ['a', 'b']) assert.equal(await emptyStep(file, site, target), 'STORAGE_TARGET_USED', site);
  });

  test('a storage used between the plan and the run is refused by the run', async () => {
    const { file } = fixtures[2].project;
    const target = s3Target(await freshBucket(made));
    const lone = 'catalog/v1/journal/ep_0v3k8m2q7x1c5b9n4d6f/000000000001.json';
    moveAcceptTestHooks.afterRecord = async () =>
      void (await openStore(s3Config(target.bucket)).putCreateOnly(lone, Buffer.from('{}')));
    try {
      const refused = await move(file, 'b', target);
      assert.match(JSON.stringify(refused.error), /STORAGE_TARGET_USED/);
    } finally {
      moveAcceptTestHooks.afterRecord = undefined;
    }
    ok(await cancel(file, 'b'), 'cancel');
    await save(file, 'b', 'goes/on');
  });

  /** How the new storage is lost, and whether a cancel can then say that it left something there. */
  const LOST = {
    'is gone': { lose: (_file, bucket) => deleteTestBucket({ ...seaweed, bucket }), left: false },
    'does not answer': {
      lose: (file) =>
        withStateDb(file, 'b', (db) =>
          db.exec(`UPDATE storage_moves SET to_storage = json_set(to_storage, '$.endpoint', 'http://127.0.0.1:1')
            WHERE state = 'failed'`),
        ),
      left: true,
    },
  };
  for (const [how, { lose, left }] of Object.entries(LOST)) {
    test(`after the fence the new storage ${how}: a cancel gives the site its own back`, async () => {
      const { file } = fixtures[2].project;
      const target = s3Target(await freshBucket(made));
      const from = await storeOf(file, 'b');
      const before = await pathsNow(file, 'b');
      assert.equal((await move(file, 'b', target, failAt('fenced'))).state, 'failed');
      await lose(file, target.bucket);
      await assert.rejects(save(file, 'b', 'refused'), { code: 'STORAGE_MOVED' });
      const { result } = ok(await cancel(file, 'b'), 'cancel');
      assert.deepEqual([result.bindingRestored, result.destinationLeft], [true, left]);
      assert.deepEqual(await storeOf(file, 'b'), from);
      await save(file, 'b', `after/${left}`);
      ok(await move(file, 'b', s3Target(await freshBucket(made))), 'a move after it');
      ok(await removeOld(file, 'b'), 'removal');
      assert.deepEqual(await pathsNow(file, 'b'), [...before, `after/${left}`].sort());
    });
  }

  /** An object with a receipt of its check, as an upload leaves them. */
  async function stored(config, text, folder, ext, more = {}) {
    const bytes = Buffer.from(text);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const store = openStore(config);
    const checked = [{ format: ext, checker: 1, ...more }];
    const receipt = { version: 1, sha256, bytes: bytes.length, checked };
    await store.putCreateOnly(`${folder}/${sha256}.${ext}`, bytes);
    await store.putCreateOnly(`file-facts/v1/${sha256}.json`, Buffer.from(JSON.stringify(receipt)));
    return { key: `file-facts/v1/${sha256}.json`, receipt };
  }

  test('receipts go with their bytes, late ones too; a cancel takes them back', async () => {
    const { file } = fixtures[0].project;
    const from = await storeOf(file, 'a');
    const picture = await stored(from, 'picture', 'private', 'png', {
      facts: { image: { width: 3, height: 2, frames: 1 } },
    });
    const song = await stored(from, 'song', 'media', 'mp3');
    const orphan = await stored(from, 'no bytes', 'media', 'mp3');
    const damaged = await stored(from, 'true bytes', 'media', 'wav');
    const wrong = `media/${damaged.receipt.sha256}.wav`;
    await bucketAdmin(from).remove([wrong]);
    await openStore(from).putCreateOnly(wrong, Buffer.from('fake bytes'));
    await bucketAdmin(from).remove([`media/${orphan.receipt.sha256}.mp3`]);

    const first = s3Target(await freshBucket(made));
    assert.equal((await move(file, 'a', first, failAt('converged'))).state, 'failed');
    assert.deepEqual(await readJsonKey(s3Config(first.bucket), picture.key), picture.receipt);
    ok(await cancel(file, 'a'), 'cancel');
    assert.deepEqual(await keysOf(s3Config(first.bucket), 'file-facts/'), []);

    const second = s3Target(await freshBucket(made));
    let late;
    const atPhase = async (phase) => {
      if (phase === 'committed') late = await stored(from, 'late', 'private', 'png');
    };
    ok(await move(file, 'a', second, atPhase), 'move');
    for (const { key, receipt } of [picture, song, late]) {
      assert.deepEqual(await readJsonKey(s3Config(second.bucket), key), receipt);
    }
    for (const { key } of [orphan, damaged]) {
      assert.equal(await readJsonKey(s3Config(second.bucket), key), null, 'a receipt without its very bytes stays');
    }
  });

  test('a reset of the new storage is refused, as of the old one', async () => {
    const { file } = fixtures[0].project;
    const refused = await withCore(file, (core) => coreErrorOf(core.sites.resetStorage({ site: 'a', confirm: 'a' })));
    assert.equal(refused.coreError.code, 'RESET_STORAGE_CATALOG');
  });
});
