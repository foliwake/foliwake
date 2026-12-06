// Acceptance of a site's storage move, end to end on a two-site server (sites in a site database): site `a`
// moves from its folder to the local SeaweedFS store, publishes there, moves back onto the folder (the
// kept old copy), and the old copy on SeaweedFS is removed. All the while a poller asks for `a`'s home page
// from the storage `a`'s settings name at that moment: it is always served (200). Site `b` is untouched
// throughout. The test store is shared: run it under the test store lock.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeLocalStores } from '../../dist/store/index.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import {
  finished,
  freshBucket,
  ok,
  previewAndPublish,
  readJsonKey,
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
} from '../core/storage-move-site.js';
import { deleteTestBucket } from '../store/helpers.js';

const POLL_EVERY_MS = 100;

/** The store settings the site's settings name now, read fresh, keys resolved. */
async function storeNow(runtime, site) {
  const { store } = await runtime.freshSiteSettings(site);
  return { ...store, accessKeyId: store.accessKeyId ?? '', secretAccessKey: store.secretAccessKey ?? '' };
}

/** Asks for the site's home page from the storage its settings name now, again and again until stopped. */
function pollHomePage(file, site) {
  const runtime = createCliRuntime({ configFile: file, contentFolder: null, debug: false });
  const seen = { statuses: [], stopped: false };
  const once = async () => seen.statuses.push((await servedPage(await storeNow(runtime, site), site)).status);
  const loop = (async () => {
    while (!seen.stopped) {
      await once().catch(() => seen.statuses.push('error'));
      await new Promise((resolve) => setTimeout(resolve, POLL_EVERY_MS));
    }
  })();
  return {
    stop: async () => {
      seen.stopped = true;
      await loop;
      return seen;
    },
  };
}

const made = [];
let fixture;

describe(
  'storage move: to other storage, back again, the old copy removed',
  { skip: skipStore, timeout: 900_000 },
  () => {
    before(async () => {
      fixture = await twoLiveSites(made);
    });
    after(async () => {
      closeLocalStores();
      closeSiteStores();
      for (const bucket of made) await deleteTestBucket({ ...seaweed, bucket }).catch(() => {});
      await fixture?.project.cleanup();
    });

    test('local → SeaweedFS → Move back → old copy removed; pages answer throughout; b untouched', async () => {
      const file = fixture.project.file;
      const core = (fn) => withCore(file, fn);
      const folder = await storeOf(file, 'a');
      const b = await storeOf(file, 'b');
      const bBefore = await snapshotOf(b);
      const bucket = await freshBucket(made);
      const poller = pollHomePage(file, 'a');
      let seen;
      try {
        const away = ok(await core(async (caller) => finished(caller, await startMove(caller, 'a', s3Target(bucket)))));
        assert.equal(away.result.to.kind, 'other');
        const release = await core((caller) => previewAndPublish(caller, 'a', fixture.project.root));
        assert.equal((await readJsonKey(s3Config(bucket), 'refs/live.json')).site_release, release);

        const back = { kind: 'previous' };
        const returned = ok(await core(async (caller) => finished(caller, await startMove(caller, 'a', back))));
        assert.ok(returned.result.alreadyThere > 0, 'the old copy already held most files');
        assert.equal((await storeOf(file, 'a')).bucket, folder.bucket);
        assert.equal((await readJsonKey(folder, 'refs/live.json')).site_release, release, 'live as it was published');

        const plan = await core((caller) => caller.sites.removePreviousStoragePlan({ site: 'a' }));
        assert.deepEqual([plan.previous.bucket, plan.problem], [bucket, null]);
        const input = { site: 'a', confirm: 'a', previous: plan.previous.move };
        ok(await core(async (caller) => finished(caller, await caller.sites.removePreviousStorage(input))));
        assert.deepEqual(await snapshotOf(s3Config(bucket)), {}, 'the old copy is gone');
        assert.equal(await readJsonKey(s3Config(bucket), 'site.json'), null);
      } finally {
        seen = await poller.stop();
      }
      assert.ok(seen.statuses.length >= 10, `polled ${seen.statuses.length} times`);
      assert.deepEqual([...new Set(seen.statuses)], [200], 'every answer was the page');

      const summary = await core((caller) => caller.sites.storageSummary({ site: 'a' }));
      assert.deepEqual([summary.kind, summary.previous, summary.canMove], ['local', null, true]);
      assert.deepEqual(await snapshotOf(b), bBefore, 'site b is untouched');
      assert.equal((await servedPage(b, 'b')).status, 200);
    });
  },
);
