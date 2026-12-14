// `sites.moveStorage` end to end (src/core/sites/storage/move*.ts, src/operations/storage-move/run.ts), on a
// local folder and the local SeaweedFS with two live sites in a site database: local disk to S3, S3 to S3,
// S3 to local disk. After each move the site's entry names the new storage, every file is there with the
// same bytes, live and preview refs are the same, an origin on the new storage serves the same pages, the
// old storage is untouched, and a publication lands in the new storage only. A publication during the copy
// is carried over by the catch-up; one asked for at the switch waits for it and lands in the new storage.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';

import { isMutableKey } from '@foliwake/versioned-repository/foliwake-records';

import { moveAcceptTestHooks } from '../../dist/core/sites/storage/move.js';
import { moveHandlerTestHooks } from '../../dist/core/sites/storage/move-handler.js';
import { moveTestHooks } from '../../dist/operations/storage-move/run-types.js';
import { bucketAdmin } from '../../dist/store/bucket-admin.js';
import { closeLocalStores, openStore } from '../../dist/store/index.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { deleteTestBucket } from '../store/helpers.js';
import { coreErrorOf } from './helpers.js';
import {
  finished,
  forgetKeptCopy,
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
} from './storage-move-site.js';

const made = [];
let fixture;

before(async () => {
  if (!skipStore) fixture = await twoLiveSites(made);
});
after(async () => {
  moveTestHooks.atPhase = undefined;
  closeLocalStores();
  closeSiteStores();
  for (const bucket of made) await deleteTestBucket({ ...seaweed, bucket }).catch(() => {});
  await fixture?.project.cleanup();
});

/** What a move must keep: every file and its bytes, both refs, the page an origin serves. */
async function siteState(config, site) {
  return {
    files: await snapshotOf(config),
    live: await readJsonKey(config, 'refs/live.json'),
    preview: await readJsonKey(config, 'refs/preview.json'),
    page: await servedPage(config, site, '/'),
  };
}

async function assertMovedIntact(site, before, from, to) {
  const moved = await siteState(to, site);
  assert.deepEqual(moved.files, before.files, 'every file, the same bytes');
  assert.deepEqual([moved.live, moved.preview], [before.live, before.preview], 'live and preview refs');
  assert.equal(moved.page.status, 200);
  assert.ok(moved.page.bytes.equals(before.page.bytes), 'the origin serves the same page');
  assert.deepEqual(await snapshotOf(from), before.files, 'the old storage is untouched');
}

describe(
  'a site moves between local disk and S3 storage, live all along',
  { skip: skipStore, timeout: 900_000 },
  () => {
    test('local disk to S3: copied, checked, switched; publishing goes to the new storage', async () => {
      const from = await storeOf(fixture.project.file, 'a');
      const before = await siteState(from, 'a');
      assert.equal(before.page.status, 200);
      // The site was adopted (`site adopt`): the new storage's own site.json keeps that provenance.
      const sourceBinding = await readJsonKey(from, 'site.json');
      await bucketAdmin(from).remove(['site.json']);
      const adoptedBinding = Buffer.from(JSON.stringify({ ...sourceBinding, adopted: true }));
      await openStore(from).putCreateOnly('site.json', adoptedBinding, 'application/json');
      const bucket = await freshBucket(made);
      const done = await withCore(fixture.project.file, async (core) => {
        const accepted = await startMove(core, 'a', s3Target(bucket));
        assert.equal(accepted.kind, 'site.move-storage');
        return ok(await finished(core, accepted), 'move');
      });
      assert.deepEqual([done.result.from.kind, done.result.to.kind], ['local', 'other']);
      assert.equal(done.result.objects, Object.keys(before.files).length);
      assert.equal(done.result.copied, done.result.objects, 'every file written by the move');
      assert.deepEqual(
        done.steps.map((step) => step.state),
        ['succeeded', 'succeeded', 'succeeded', 'succeeded'],
      );
      const to = await storeOf(fixture.project.file, 'a');
      assert.equal(to.bucket, bucket, 'the site entry names the new storage');
      const moved = await readJsonKey(to, 'site.json');
      assert.deepEqual([moved.site, moved.adopted], ['a', true], 'the new site.json keeps the adoption');
      await assertMovedIntact('a', before, from, to);
      const published = await withCore(fixture.project.file, (core) =>
        previewAndPublish(core, 'a', fixture.project.root),
      );
      assert.equal((await readJsonKey(to, 'refs/live.json')).site_release, published, 'live moved on there');
      assert.deepEqual(await snapshotOf(from), before.files, 'nothing reached the old storage');
    });

    test('one kept old copy at a time: a second move is refused until the first copy is gone', async () => {
      const target = s3Target(await freshBucket(made));
      await withCore(fixture.project.file, async (core) => {
        const plan = await core.sites.moveStoragePlan({ site: 'a', target });
        assert.equal(plan.problem.code, 'STORAGE_PREVIOUS_KEPT');
        const input = { site: 'a', target, confirm: 'a', expect: plan.expect };
        const refused = await coreErrorOf(core.sites.moveStorage(input));
        assert.equal(refused.coreError.code, 'STORAGE_PREVIOUS_KEPT');
        assert.match(refused.coreError.message, /Remove the old copy, or move back to it/);
        const summary = await core.sites.storageSummary({ site: 'a' });
        assert.deepEqual([summary.canMove, summary.moveUnavailable.code], [false, 'STORAGE_PREVIOUS_KEPT']);
      });
      await forgetKeptCopy(fixture.project.file, 'a');
    });

    // Two acceptances overlap: the first passes its checks, the second runs to its end, then the first
    // inserts its move. It must see the move that ended (its old copy is kept, the storage changed).
    test('a move accepted while another one ends is refused: one old copy, one storage', async () => {
      const first = s3Target(await freshBucket(made));
      const second = s3Target(await freshBucket(made));
      const secondBucket = second.bucket;
      let ran = false;
      moveAcceptTestHooks.beforeInsert = async () => {
        if (ran) return;
        ran = true;
        await withCore(fixture.project.file, async (core) =>
          ok(await finished(core, await startMove(core, 'a', second)), 'the other move'),
        );
      };
      let refused;
      try {
        refused = await withCore(fixture.project.file, async (core) => coreErrorOf(startMove(core, 'a', first)));
      } finally {
        moveAcceptTestHooks.beforeInsert = undefined;
      }
      assert.equal(ran, true);
      assert.equal(refused.coreError.code, 'STORAGE_CHANGED');
      assert.equal((await storeOf(fixture.project.file, 'a')).bucket, secondBucket, 'the other move stands');
      const view = await withCore(fixture.project.file, (core) => core.sites.storageMove({ site: 'a' }));
      assert.equal(view.move.state, 'done');
      await forgetKeptCopy(fixture.project.file, 'a');
    });

    // Two acceptances record their moves at the same moment, each on its own connection: the record is one
    // synchronous transaction, so one is accepted and the other refused at once (no lock wait, no stall).
    test('two acceptances record at the same moment: one move, the other refused at once', async () => {
      const targets = [s3Target(await freshBucket(made)), s3Target(await freshBucket(made))];
      let arrived = 0;
      let release;
      const together = new Promise((resolve) => (release = resolve));
      moveAcceptTestHooks.beforeRecord = async () => {
        arrived += 1;
        if (arrived === 2) release();
        await together;
      };
      const started = Date.now();
      let answers;
      try {
        const accept = (target) =>
          withCore(fixture.project.file, async (core) => {
            const accepted = await startMove(core, 'a', target).catch((error) => error);
            if (accepted.coreError) return accepted.coreError.code;
            return ok(await finished(core, accepted), 'the accepted move').state;
          });
        answers = await Promise.all(targets.map(accept));
      } finally {
        moveAcceptTestHooks.beforeRecord = undefined;
      }
      assert.deepEqual(answers.sort(), ['STORAGE_MOVING', 'succeeded']);
      assert.ok(Date.now() - started < 60_000);
      await forgetKeptCopy(fixture.project.file, 'a');
    });

    // The overlap reaches the record itself: the storage was read again before the other move ended, so only
    // the record's own transaction sees the old copy it left.
    test('a move that ends between the fresh read and the record: refused as a kept copy', async () => {
      const first = s3Target(await freshBucket(made));
      const second = s3Target(await freshBucket(made));
      let ran = false;
      moveAcceptTestHooks.beforeRecord = async () => {
        if (ran) return;
        ran = true;
        await withCore(fixture.project.file, async (core) =>
          ok(await finished(core, await startMove(core, 'a', second)), 'other'),
        );
      };
      let refused;
      try {
        refused = await withCore(fixture.project.file, async (core) => coreErrorOf(startMove(core, 'a', first)));
      } finally {
        moveAcceptTestHooks.beforeRecord = undefined;
      }
      assert.equal(ran, true);
      assert.equal(refused.coreError.code, 'STORAGE_PREVIOUS_KEPT');
      assert.equal((await storeOf(fixture.project.file, 'a')).bucket, second.bucket, 'the other move stands');
      await forgetKeptCopy(fixture.project.file, 'a');
    });

    // Recorded, then the process died before its operation was submitted: Resume submits that very operation
    // (by the move's admission key) and the move goes on; until then no other move starts.
    test('a move recorded before its operation was submitted: Resume starts it', async () => {
      const target = s3Target(await freshBucket(made));
      moveAcceptTestHooks.afterRecord = async () => {
        throw new Error('the process stopped here');
      };
      try {
        await withCore(fixture.project.file, (core) => assert.rejects(startMove(core, 'a', target)));
      } finally {
        moveAcceptTestHooks.afterRecord = undefined;
      }
      const done = await withCore(fixture.project.file, async (core) => {
        const { move } = await core.sites.storageMove({ site: 'a' });
        assert.deepEqual([move.operation, move.can.resume], [null, true], 'recorded, never started');
        const other = s3Target(await freshBucket(made));
        assert.equal((await core.sites.moveStoragePlan({ site: 'a', target: other })).problem.code, 'STORAGE_MOVING');
        const moves = async () =>
          (await core.operations.list({ site: 'a', limit: 200 })).operations.filter(
            (o) => o.kind === 'site.move-storage',
          );
        const before = (await moves()).length;
        const resumed = await core.sites.resumeStorageMove({ site: 'a', move: move.id });
        assert.equal((await moves()).length, before + 1, 'the failed acceptance had submitted none; now one');
        return ok(await finished(core, resumed), 'resume');
      });
      assert.equal(done.result.resumed, false, 'its first run');
      assert.equal((await storeOf(fixture.project.file, 'a')).bucket, target.bucket);
      await forgetKeptCopy(fixture.project.file, 'a');
    });

    // The first operation ends before it claims the move; then two resumes while the replacement has not
    // claimed it yet: one replacement, and the status says the move is starting (not resumable) and names it.
    test('an admission that ended unclaimed, then two resumes before the claim: one replacement', async () => {
      const target = s3Target(await freshBucket(made));
      moveHandlerTestHooks.beforeClaim = async () => {
        moveHandlerTestHooks.beforeClaim = undefined;
        throw new Error('ended before it claimed the move');
      };
      const first = await withCore(fixture.project.file, async (core) =>
        finished(core, await startMove(core, 'a', target)),
      );
      assert.equal(first.state, 'failed', 'the first operation ended without claiming');
      let letGo;
      const gate = new Promise((resolve) => (letGo = resolve));
      moveHandlerTestHooks.beforeClaim = () => gate;
      try {
        await withCore(fixture.project.file, async (core) => {
          const { move } = await core.sites.storageMove({ site: 'a' });
          const resume = () => core.sites.resumeStorageMove({ site: 'a', move: move.id });
          const [one, two] = await Promise.all([resume(), resume()]);
          assert.equal(one.id, two.id, 'one operation');
          assert.notEqual(one.id, first.id, 'a replacement');
          const starting = (await core.sites.storageMove({ site: 'a' })).move;
          assert.deepEqual([starting.state, starting.can.resume, starting.operation], ['running', false, one.id]);
          assert.equal((await resume()).id, one.id, 'a third resume finds it too');
          letGo();
          ok(await finished(core, one), 'the one run');
        });
      } finally {
        letGo();
        moveHandlerTestHooks.beforeClaim = undefined;
      }
      assert.equal((await storeOf(fixture.project.file, 'a')).bucket, target.bucket);
      await forgetKeptCopy(fixture.project.file, 'a');
    });

    test("client keys: the engine's own prefix is refused; a key reused after a failed admission goes on", async () => {
      const target = s3Target(await freshBucket(made));
      await withCore(fixture.project.file, async (core) => {
        const { expect } = await core.sites.moveStoragePlan({ site: 'a', target });
        const input = { site: 'a', target, confirm: 'a', expect };
        const own = { ...input, idempotencyKey: 'move-admit:sm_00000000000000000000000000000000:1' };
        assert.equal((await coreErrorOf(core.sites.moveStorage(own))).coreError.code, 'INVALID_INPUT');
        const move = `sm_${'0'.repeat(32)}`;
        const resume = { site: 'a', move, idempotencyKey: 'move-admit:x-y-z' };
        assert.equal((await coreErrorOf(core.sites.resumeStorageMove(resume))).coreError.code, 'INVALID_INPUT');
        const keyed = { ...input, idempotencyKey: 'client-key-0001' };
        moveAcceptTestHooks.afterRecord = async () => {
          throw new Error('the process stopped here');
        };
        try {
          await assert.rejects(core.sites.moveStorage(keyed));
        } finally {
          moveAcceptTestHooks.afterRecord = undefined;
        }
        const recorded = (await core.sites.storageMove({ site: 'a' })).move.id;
        const again = await core.sites.moveStorage(keyed);
        ok(await finished(core, again), 'the same request again');
        assert.equal((await core.sites.storageMove({ site: 'a' })).move.id, recorded, 'the same move');
      });
      assert.equal((await storeOf(fixture.project.file, 'a')).bucket, target.bucket);
      await forgetKeptCopy(fixture.project.file, 'a');
    });

    // A request retried after its move succeeded: the same operation, and the move admits nothing more.
    test('the same request again after the move succeeded: the same operation, no new admission', async () => {
      const target = s3Target(await freshBucket(made));
      const attempts = async () => {
        const settings = await withCore(fixture.project.file, (_core, runtime) => runtime.siteSettings('a'));
        const db = new DatabaseSync(settings.dbPath, { readOnly: true });
        try {
          return db.prepare('SELECT id, admission_attempt FROM storage_moves ORDER BY started_at DESC LIMIT 1').get();
        } finally {
          db.close();
        }
      };
      await withCore(fixture.project.file, async (core) => {
        const { expect } = await core.sites.moveStoragePlan({ site: 'a', target });
        const request = { site: 'a', target, confirm: 'a', expect, idempotencyKey: 'client-key-retried-01' };
        const first = ok(await finished(core, await core.sites.moveStorage(request)), 'move');
        const before = await attempts();
        const again = await core.sites.moveStorage(request);
        assert.equal(again.id, first.id, 'the same operation');
        assert.equal(again.state, 'succeeded');
        assert.deepEqual(await attempts(), before, 'no admission added');
      });
      await forgetKeptCopy(fixture.project.file, 'a');
    });

    test('S3 to S3, with publications during the copy and at the switch: none is lost', async () => {
      const from = await storeOf(fixture.project.file, 'a');
      const bucket = await freshBucket(made);
      const { root } = fixture.project;
      let duringCopy = null;
      let atSwitch = null;
      moveTestHooks.atPhase = async (phase) => {
        // While the copy runs, publishing goes on (into the old storage); the catch-up carries it over.
        if (phase === 'copied')
          duringCopy = await withCore(fixture.project.file, (core) => previewAndPublish(core, 'a', root));
        // Under the switch's locks: a new publication waits for the switch, then goes to the new storage.
        if (phase === 'final') atSwitch = withCore(fixture.project.file, (core) => previewAndPublish(core, 'a', root));
      };
      let done;
      try {
        done = await withCore(fixture.project.file, async (core) =>
          ok(await finished(core, await startMove(core, 'a', s3Target(bucket))), 'move'),
        );
      } finally {
        moveTestHooks.atPhase = undefined;
      }
      const to = await storeOf(fixture.project.file, 'a');
      assert.equal(to.bucket, bucket);
      const oldLive = await readJsonKey(from, 'refs/live.json');
      assert.equal(oldLive.site_release, duringCopy, 'the old storage got the publication made during the copy');
      const switchedLive = await atSwitch;
      assert.equal(
        (await readJsonKey(to, 'refs/live.json')).site_release,
        switchedLive,
        'the one at the switch is live',
      );
      assert.equal(
        (await readJsonKey(from, 'refs/live.json')).site_release,
        duringCopy,
        'it never reached the old storage',
      );
      const files = await snapshotOf(to);
      // Every write-once file of the old storage is in the new one, byte for byte (refs moved on since).
      const writeOnce = Object.entries(await snapshotOf(from)).filter(([key]) => !isMutableKey(key));
      for (const [key, sha] of writeOnce) assert.equal(files[key], sha, key);
      const journal = await withCore(fixture.project.file, (core) => core.operations.list({ site: 'a', limit: 50 }));
      const late = journal.operations.find(
        (operation) => operation.kind === 'publish' && operation.result?.siteRelease === switchedLive,
      );
      assert.ok(late.startedAt >= done.result.switchedAt, 'the publication at the switch was accepted after it');
    });

    test('S3 to local disk: the folder is made, the site is served from it', async () => {
      const from = await storeOf(fixture.project.file, 'b');
      const before = await siteState(from, 'b');
      const options = { localStorageRoot: fixture.homeRoot };
      const done = await withCore(
        fixture.project.file,
        async (core) => ok(await finished(core, await startMove(core, 'b', { kind: 'local' })), 'move'),
        options,
      );
      assert.deepEqual([done.result.from.kind, done.result.to.kind], ['other', 'local']);
      const to = await storeOf(fixture.project.file, 'b');
      assert.ok(to.endpoint.startsWith(fixture.homeRoot), 'the installation folder');
      await assertMovedIntact('b', before, from, to);
      const view = await withCore(fixture.project.file, (core) => core.sites.storageMove({ site: 'b' }));
      assert.deepEqual([view.move.state, view.move.serving, view.move.stalled], ['done', 'to', false]);
      const summary = await withCore(fixture.project.file, (core) => core.sites.storageSummary({ site: 'b' }));
      assert.equal(summary.kind, 'local');
      assert.equal(summary.usage.objects, done.result.objects + 1, 'the files and its own site.json');
    });

    // The same overlap with a move that stops instead of ending: the storage is the same, so only the
    // check made in the insert's own transaction sees the other, unfinished move.
    test('a move accepted while another one was recorded and stopped is refused (STORAGE_MOVING)', async () => {
      await forgetKeptCopy(fixture.project.file, 'b');
      const first = s3Target(await freshBucket(made));
      const second = s3Target(await freshBucket(made));
      let ran = false;
      moveAcceptTestHooks.beforeInsert = async () => {
        if (ran) return;
        ran = true;
        moveTestHooks.atPhase = async (phase) => {
          if (phase !== 'copied') return;
          const { move } = await withCore(fixture.project.file, (core) => core.sites.storageMove({ site: 'b' }));
          await withCore(fixture.project.file, (core) => core.sites.stopStorageMove({ site: 'b', move: move.id }));
        };
        const stopped = await withCore(fixture.project.file, async (core) =>
          finished(core, await startMove(core, 'b', second)),
        );
        assert.equal(stopped.state, 'cancelled');
      };
      let refused;
      try {
        refused = await withCore(fixture.project.file, async (core) => coreErrorOf(startMove(core, 'b', first)));
      } finally {
        moveAcceptTestHooks.beforeInsert = undefined;
        moveTestHooks.atPhase = undefined;
      }
      assert.equal(ran, true);
      assert.equal(refused.coreError.code, 'STORAGE_MOVING');
      const view = await withCore(fixture.project.file, (core) => core.sites.storageMove({ site: 'b' }));
      assert.equal(view.move.state, 'stopped', 'only the other move is recorded');
    });
  },
);
