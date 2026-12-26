// The keys of a founding that lost its writer in a storage move (src/operations/storage-move/protected-keys.ts, docs/
// contracts/media-catalog.md §2.4): no step reads, records, copies, checks or removes one, whichever side it is on, also
// when an earlier version recorded it for the copy. They stay where they are, that storage takes no site again, and the
// site can found its catalog on the storage it moved to. Real moves on local folders and the local SeaweedFS. (A catalog
// that moves: storage-move-catalog.test.js.)
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { GENESIS_KEY, entryKey } from '../../dist/catalog/index.js';
import { moveTestHooks } from '../../dist/operations/storage-move/run-types.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { bucketAdmin } from '../../dist/store/bucket-admin.js';
import { closeLocalStores, openStore } from '../../dist/store/index.js';
import { createPicture, request } from '../catalog/journal-helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import { catalogSiteOf, freshCatalog, heldWrite, scopeOf } from './catalog-write-site.js';
import {
  finished,
  freshBucket,
  ok,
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

const PREFIX = 'catalog/v1/';
const ORPHAN = entryKey('ep_0v3k8m2q7x1c5b9n4d6f', 1);
const BACK = { kind: 'previous' };
const made = [];
const touched = [];
let fixture;

const file = () => fixture.project.file;
const core = (fn) => withCore(file(), fn);

const keysOf = async (config, prefix = '') => {
  const keys = [];
  for await (const page of bucketAdmin(config).list({ prefix })) keys.push(...page.map(({ key }) => key));
  return keys;
};
const seed = async (config, key = ORPHAN) => {
  assert.equal((await openStore(config).putCreateOnly(key, Buffer.from('{}'))).status, 'created');
};

/** The place with every call of a step noted that names a protected key, or is shown one. */
function watched(place) {
  const note = (name, value) => {
    for (const key of [value].flat()) if (typeof key === 'string' && key.startsWith(PREFIX)) touched.push([name, key]);
  };
  const watch = (port) =>
    Object.fromEntries(
      Object.entries(port).map(([name, member]) => [
        name,
        typeof member !== 'function'
          ? member
          : (...args) => {
              note(name, args[0]);
              return member.apply(port, args);
            },
      ]),
    );
  async function* list(...args) {
    for await (const page of place.admin.list(...args)) {
      note(
        'list',
        page.map(({ key }) => key),
      );
      yield page;
    }
  }
  return { store: watch(place.store), admin: { ...watch(place.admin), list } };
}

async function runWith(atPhase, work) {
  moveTestHooks.places = (from, to) => [watched(from), watched(to)];
  moveTestHooks.atPhase = atPhase;
  try {
    return await core(async (caller) => finished(caller, await work(caller)));
  } finally {
    moveTestHooks.places = undefined;
    moveTestHooks.atPhase = undefined;
  }
}

const move = (site, target, atPhase) => runWith(atPhase, (caller) => startMove(caller, site, target));
const moveOf = async (caller, site) => (await caller.sites.storageMove({ site })).move.id;
const failAt = (phase) => (reached) => {
  if (reached === phase) throw new Error(`test: the run fails at ${phase}`);
};
const removePrevious = (site) =>
  core(async (caller) => {
    const { previous } = await caller.sites.removePreviousStoragePlan({ site });
    const asked = { site, confirm: site, previous: previous.move };
    return finished(caller, await caller.sites.removePreviousStorage(asked));
  });

/** Rows an earlier version would have recorded for the copy, one in each state, the root as a ref. */
const recordRows = (site) =>
  withStateDb(file(), site, (db) => {
    const { id, pass } = db
      .prepare('SELECT id, last_pass AS pass FROM storage_moves WHERE site = ? ORDER BY started_at DESC LIMIT 1')
      .get(site);
    const insert = db.prepare(`INSERT INTO storage_move_objects
      (move_id, key, size, sha256, state, wrote, mutable, first_pass, changed_pass, pass)
      VALUES (?, ?, 2, ?, ?, 1, ?, ?, ?, ?)`);
    const sha = '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a';
    const rows = [
      [ORPHAN, 'listed', 0],
      [GENESIS_KEY, 'copied', 0],
      [`${PREFIX}epoch.json`, 'verified', 1],
    ];
    for (const [key, state, mutable] of rows) insert.run(id, key, sha, state, mutable, pass, pass, pass);
  });

/** The site founds a catalog on the storage it uses now, whatever keys were left there. */
async function requireFounds(site) {
  const now = await catalogSiteOf(file(), site);
  const asked = request([createPicture(scopeOf(now), 'after/move')]);
  const { result } = await freshCatalog(now).write((writer) => writer.commit(asked));
  assert.equal(result, 'applied');
}

describe('the keys of a media catalog in a storage move', { skip: skipStore, timeout: 900_000 }, () => {
  before(async () => (fixture = await twoLiveSites(made)));
  after(async () => {
    closeLocalStores();
    closeSiteStores();
    for (const bucket of made) await deleteTestBucket({ ...seaweed, bucket }).catch(() => {});
    await fixture?.project.cleanup();
  });

  for (const site of ['a', 'b']) {
    test(`site ${site}: a cancelled move leaves the keys on both sides`, async () => {
      const from = await storeOf(file(), site);
      await seed(from);
      const to = s3Config(await freshBucket(made));
      const run = await move(site, s3Target(to.bucket), failAt('verified'));
      assert.equal(run.state, 'failed');
      await seed(to);
      const cancel = async (caller) =>
        finished(caller, await caller.sites.cancelStorageMove({ site, move: await moveOf(caller, site) }));
      ok(await core(cancel), 'cancel');
      assert.deepEqual(await keysOf(to), [ORPHAN], 'only the key of a catalog is left');
      assert.deepEqual([await keysOf(from, PREFIX), touched], [[ORPHAN], []]);
    });

    test(`site ${site}: a resumed move drops the rows recorded earlier`, async () => {
      const from = await storeOf(file(), site);
      const to = s3Config(await freshBucket(made));
      assert.equal((await move(site, s3Target(to.bucket), failAt('copied'))).state, 'failed');
      await recordRows(site);
      const resume = async (caller) => caller.sites.resumeStorageMove({ site, move: await moveOf(caller, site) });
      ok(await runWith(undefined, resume), 'resume');
      assert.deepEqual(await keysOf(to, PREFIX), [], 'none was copied');
      assert.deepEqual([await keysOf(from, PREFIX), touched], [[ORPHAN], []]);
    });

    test(`site ${site}: removing the old copy leaves the keys, and that storage is not empty`, async () => {
      const [{ previous }] = [await core((caller) => caller.sites.removePreviousStoragePlan({ site }))];
      const old = await core((caller) => caller.sites.storageSummary({ site }));
      assert.equal(old.previous.move, previous.move);
      const config = await withStateDb(file(), site, (db) =>
        JSON.parse(db.prepare('SELECT from_storage AS place FROM storage_moves WHERE id = ?').get(previous.move).place),
      );
      ok(await removePrevious(site), 'removal');
      const place = { ...seaweed, endpoint: config.endpoint, bucket: config.bucket };
      assert.deepEqual(await keysOf(place), [ORPHAN]);
      if (site === 'a') return;
      const target = s3Target(config.bucket);
      const check = await core((caller) => caller.sites.checkStorageTarget({ site: 'a', target }));
      const empty = check.steps.find(({ id }) => id === 'empty');
      assert.equal(empty.code, 'STORAGE_TARGET_USED', JSON.stringify(check.steps));
    });
  }

  test('a storage where a founding was lost takes the site back no more; it founds its catalog where it is', async () => {
    const first = await catalogSiteOf(file(), 'b');
    const held = heldWrite(first, GENESIS_KEY);
    const asked = request([createPicture(scopeOf(first), 'lost/one')]);
    const budgets = { commitMs: 1200, reserveMs: 200 };
    const lost = freshCatalog(held.site, { budgets }).write((writer) => writer.commit(asked));
    await assert.rejects(lost, { code: 'CATALOG_BUSY' });
    ok(await move('b', s3Target(await freshBucket(made))), 'move');
    assert.equal((await held.land()).status, 'created', 'genesis landed in the old storage');
    await assert.rejects(move('b', BACK), /STORAGE_TARGET_USED/);
    ok(await removePrevious('b'), 'removal');
    assert.deepEqual(touched, []);
    await requireFounds('b');
  });
});
