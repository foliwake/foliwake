// Control of a storage move (src/core/sites/storage/move-control.ts, publishing-gate.ts): who may, pause
// publishing (writes refused during the move, open again after it, after a stop, and on a resumed run taken
// again), stop and resume (no checked file copied twice), refusals while a move is unfinished, a target
// that holds another site or other files, this site's own partial copy accepted only with its move record,
// and no key value in any answer, operation row, state table or log line.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { createCaller } from '../../dist/core/index.js';
import { moveTestHooks } from '../../dist/operations/storage-move/run-types.js';
import { refreshSiteCaches } from '../../dist/core/sites/storage/move-caches.js';
import { StoreError, closeLocalStores, openStore } from '../../dist/store/index.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { makeProject } from '../publish/sites-helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import { asRole, coreErrorOf, fakeRuntime, memberOf } from './helpers.js';
import {
  KEY_VALUES,
  editContent,
  finished,
  forgetKeptCopy,
  freshBucket,
  ok,
  previewAndPublish,
  readJsonKey,
  s3Config,
  s3Target,
  seaweed,
  skipStore,
  snapshotOf,
  startMove,
  storeOf,
  twoLiveSites,
  withCore,
} from './storage-move-site.js';

describe('who may move storage', () => {
  const { runtime } = fakeRuntime({ org: 'acme' });
  const target = { kind: 'local' };
  const move = `sm_${'0'.repeat(32)}`;
  const expect = { from: 'st_x' };
  const calls = {
    moveStoragePlan: (core) => core.sites.moveStoragePlan({ site: 'acme', target }),
    moveStorage: (core) => core.sites.moveStorage({ site: 'acme', target, confirm: 'acme', expect }),
    stopStorageMove: (core) => core.sites.stopStorageMove({ site: 'acme', move }),
    resumeStorageMove: (core) => core.sites.resumeStorageMove({ site: 'acme', move }),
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
  test('storageMove: a developer ROLE_FORBIDS, another organisation FORBIDDEN', async () => {
    const as = (grant) => createCaller(runtime, { grant }).sites.storageMove({ site: 'acme' });
    assert.equal((await coreErrorOf(as(asRole('acme', 'developer')))).coreError.code, 'ROLE_FORBIDS');
    assert.equal((await coreErrorOf(as(memberOf('other-org')))).coreError.code, 'FORBIDDEN');
  });
});

test('a server that lists its sites in its file is refused (SITES_IN_FILE)', async () => {
  // Its storage on a local folder: nothing here needs the S3 store.
  const project = await makeProject({ ids: ['f'], endpoint: pathToFileURL(path.join(os.tmpdir(), 'e2b-unused')).href });
  try {
    await withCore(project.file, async (core) => {
      const target = s3Target('foliwake-test-never-made');
      const plan = await core.sites.moveStoragePlan({ site: 'f', target });
      assert.equal(plan.problem.code, 'SITES_IN_FILE');
      const refused = await coreErrorOf(
        core.sites.moveStorage({ site: 'f', target, confirm: 'f', expect: { from: 'x' } }),
      );
      assert.equal(refused.coreError.code, 'SITES_IN_FILE');
    });
  } finally {
    await project.cleanup();
  }
});

const made = [];
let fixture;
/** Every answer and row the tests saw, and every log line: none may hold a key value. */
const seen = [];

describe('pause, stop and resume of a storage move', { skip: skipStore, timeout: 900_000 }, () => {
  before(async () => {
    fixture = await twoLiveSites(made);
  });
  after(async () => {
    moveTestHooks.atPhase = undefined;
    moveTestHooks.places = undefined;
    closeLocalStores();
    closeSiteStores();
    for (const bucket of made) await deleteTestBucket({ ...seaweed, bucket }).catch(() => {});
    await fixture?.project.cleanup();
  });

  const core = (fn, options) =>
    withCore(
      fixture.project.file,
      async (caller, runtime, logs) => {
        try {
          const answer = await fn(caller, runtime);
          seen.push(answer);
          return answer;
        } finally {
          seen.push(...logs);
        }
      },
      options,
    );

  /** A preview the gate refuses while the move holds publishing: its code. */
  const previewRefusal = (site) =>
    core(async (caller) => {
      await editContent(fixture.project.root, site);
      const failure = await coreErrorOf(
        caller.channels.preview({
          site,
          pages: null,
          expect: { preview: (await caller.sites.status({ site })).preview.site_release },
        }),
      );
      return failure.coreError;
    });

  test('pause publishing: a preview is refused during the move and works after it', async () => {
    const bucket = await freshBucket(made);
    let refused = null;
    moveTestHooks.atPhase = async (phase) => {
      if (phase === 'copied') refused = await previewRefusal('a');
    };
    let done;
    try {
      done = await core(async (caller) =>
        ok(await finished(caller, await startMove(caller, 'a', s3Target(bucket), { pausePublishing: true })), 'move'),
      );
    } finally {
      moveTestHooks.atPhase = undefined;
    }
    assert.equal(refused.code, 'STORAGE_MOVE_IN_PROGRESS');
    assert.equal(refused.retryable, true);
    assert.equal(done.result.pausedPublishing, true);
    const view = await core((caller) => caller.sites.storageMove({ site: 'a' }));
    assert.deepEqual([view.move.state, view.move.pausePublishing], ['done', true]);
    const live = await core((caller) => previewAndPublish(caller, 'a', fixture.project.root));
    assert.equal(
      (await readJsonKey(s3Config(bucket), 'refs/live.json')).site_release,
      live,
      'publishing is open again',
    );
  });

  test('stop (publishing open again), refusals while unfinished, own copy, resume without copying twice', async () => {
    const from = await storeOf(fixture.project.file, 'b');
    const bucket = await freshBucket(made);
    let stopped = null;
    moveTestHooks.atPhase = async (phase) => {
      if (phase !== 'verified') return;
      const { move } = await core((caller) => caller.sites.storageMove({ site: 'b' }));
      stopped = await core((caller) => caller.sites.stopStorageMove({ site: 'b', move: move.id }));
    };
    let first;
    try {
      first = await core(async (caller) =>
        finished(caller, await startMove(caller, 'b', s3Target(bucket), { pausePublishing: true })),
      );
    } finally {
      moveTestHooks.atPhase = undefined;
    }
    assert.equal(stopped.state, 'stopping');
    assert.equal(first.state, 'cancelled', JSON.stringify(first.error));
    const view = (await core((caller) => caller.sites.storageMove({ site: 'b' }))).move;
    assert.deepEqual([view.state, view.serving, view.can.resume, view.can.stop], ['stopped', 'from', true, false]);
    assert.equal((await storeOf(fixture.project.file, 'b')).bucket, from.bucket, 'the site still uses its storage');

    // Publishing is open again while the move is stopped (into the old storage, which the resume catches up).
    const duringStop = await core((caller) => previewAndPublish(caller, 'b', fixture.project.root));

    // While the move is unfinished: no second move, no reset, no delete.
    const other = await freshBucket(made);
    const refusals = await core(async (caller) => ({
      second: (
        await coreErrorOf(
          caller.sites.moveStorage({
            site: 'b',
            target: s3Target(other),
            confirm: 'b',
            expect: (await caller.sites.moveStoragePlan({ site: 'b', target: s3Target(other) })).expect,
          }),
        )
      ).coreError.code,
      reset: (await coreErrorOf(caller.sites.resetStorage({ site: 'b', confirm: 'b' }))).coreError.code,
      remove: (await coreErrorOf(caller.sites.delete({ site: 'b', confirm: 'b', force: true }))).coreError.code,
      summary: (await caller.sites.storageSummary({ site: 'b' })).moveUnavailable.code,
    }));
    assert.deepEqual(refusals, {
      second: 'STORAGE_MOVING',
      reset: 'STORAGE_MOVING',
      remove: 'STORAGE_MOVING',
      summary: 'STORAGE_MOVING',
    });

    // The stopped move's partial copy passes the target check as this site's own; it has a move record.
    const own = await core((caller) => caller.sites.checkStorageTarget({ site: 'b', target: s3Target(bucket) }));
    assert.deepEqual([own.ok, own.ownCopy], [true, true], JSON.stringify(own.steps));

    // The resume copies only what is new; a checked file is never written again; publishing is held again.
    const checked = await snapshotOf(s3Config(bucket));
    const rewritten = [];
    moveTestHooks.places = (fromPlace, to) => [
      fromPlace,
      {
        ...to,
        store: {
          ...to.store,
          putCreateOnly: (key, ...rest) => {
            if (key in checked) rewritten.push(key);
            return to.store.putCreateOnly(key, ...rest);
          },
        },
      },
    ];
    let heldAgain = null;
    moveTestHooks.atPhase = async (phase) => {
      if (phase === 'copied') heldAgain = await previewRefusal('b');
    };
    let resumed;
    try {
      resumed = await core(async (caller) =>
        ok(await finished(caller, await caller.sites.resumeStorageMove({ site: 'b', move: view.id })), 'resume'),
      );
    } finally {
      moveTestHooks.places = undefined;
      moveTestHooks.atPhase = undefined;
    }
    assert.equal(heldAgain.code, 'STORAGE_MOVE_IN_PROGRESS', 'the resumed run holds publishing again');
    assert.deepEqual(rewritten, [], 'no checked file is written again');
    assert.equal(resumed.result.resumed, true);
    assert.equal((await readJsonKey(s3Config(bucket), 'refs/live.json')).site_release, duringStop);
    assert.equal((await storeOf(fixture.project.file, 'b')).bucket, bucket);
    assert.deepEqual(await snapshotOf(s3Config(bucket)), await snapshotOf(from), 'the same files, the same bytes');
  });

  test('a target that holds another site, or other files, is refused; nothing is written to it', async () => {
    await forgetKeptCopy(fixture.project.file, 'a');
    const foreign = await freshBucket(made);
    const record = {
      schema: 'site-binding/1',
      site: 'z',
      storage_target: `${seaweed.endpoint}/${foreign}`,
      created_at: new Date().toISOString(),
      adopted: false,
    };
    await openStore(s3Config(foreign)).putCreateOnly(
      'site.json',
      Buffer.from(JSON.stringify(record)),
      'application/json',
    );
    const full = await freshBucket(made);
    await openStore(s3Config(full)).putCreateOnly('pages/old.html', Buffer.from('old'));
    const codes = await core(async (caller) => {
      const refuse = async (bucket) => {
        const target = s3Target(bucket);
        const { expect } = await caller.sites.moveStoragePlan({ site: 'a', target });
        return (await coreErrorOf(caller.sites.moveStorage({ site: 'a', target, confirm: 'a', expect }))).coreError
          .code;
      };
      return [await refuse(foreign), await refuse(full)];
    });
    assert.deepEqual(codes, ['STORAGE_TARGET_FOREIGN', 'STORAGE_TARGET_NOT_EMPTY']);
    assert.deepEqual(Object.keys(await snapshotOf(s3Config(full))), ['pages/old.html']);
    const wrong = await core(async (caller) => {
      const target = s3Target(await freshBucket(made));
      return [
        (await coreErrorOf(caller.sites.moveStorage({ site: 'a', target, confirm: 'b', expect: { from: 'x' } })))
          .coreError.code,
        (await coreErrorOf(caller.sites.moveStorage({ site: 'a', target, confirm: 'a', expect: { from: 'st_other' } })))
          .coreError.code,
      ];
    });
    assert.deepEqual(wrong, ['STORAGE_MOVE_CONFIRMATION_MISMATCH', 'STORAGE_CHANGED']);
  });

  test("an organisation admin cannot stop the owner's move (operations.cancel)", async () => {
    const journal = await core((caller) => caller.operations.list({ site: 'b', limit: 50 }));
    const move = journal.operations.find((operation) => operation.kind === 'site.move-storage');
    await withCore(fixture.project.file, async (_caller, runtime) => {
      const admin = createCaller(runtime, { grant: asRole('default', 'admin') });
      const refused = await coreErrorOf(admin.operations.cancel({ site: 'b', id: move.id }));
      assert.equal(refused.coreError.code, 'INSTALLATION_REQUIRED');
    });
  });

  test('failures that quote the keys (a provider, a cache): the logs keep fixed fields only', async () => {
    await forgetKeptCopy(fixture.project.file, 'a');
    const bucket = await freshBucket(made);
    const quoting = `AccessDenied for ${KEY_VALUES.join(' and ')}`;
    const refuse = async () => {
      throw new StoreError('integrity', `put: HTTP 403 ${quoting}`, { status: 403 });
    };
    moveTestHooks.places = (from, to) => [from, { ...to, store: { ...to.store, putCreateOnly: refuse } }];
    let failed;
    try {
      failed = await core(async (caller) => finished(caller, await startMove(caller, 'a', s3Target(bucket))));
    } finally {
      moveTestHooks.places = undefined;
    }
    assert.equal(failed.state, 'failed');
    assert.equal(failed.error.code, 'STORAGE_MOVE_STOPPED');
    const view = await core((caller) => caller.sites.storageMove({ site: 'a' }));
    assert.equal(view.move.state, 'failed');
    const logs = [];
    const purger = { kind: 'varnish', purge: async () => Promise.reject(new Error(quoting)) };
    const caches = await refreshSiteCaches(
      { id: 'a' },
      view.move.id,
      (line) => logs.push(line),
      async () => purger,
    );
    assert.deepEqual(caches, [{ target: 'varnish', ok: false }]);
    assert.ok(logs.length > 0, 'the cache failure is logged');
    seen.push(logs, caches);
  });

  test('no key value in any answer, operation row, move record or log line', async () => {
    const journal = await core(async (caller) => [
      await caller.operations.list({ site: 'a', limit: 100 }),
      await caller.operations.list({ site: 'b', limit: 100 }),
    ]);
    const tables = [];
    for (const site of ['a', 'b']) {
      const db = new DatabaseSync(path.join(fixture.project.root, 'state', site, 'publisher.sqlite'), {
        readOnly: true,
      });
      try {
        tables.push(db.prepare('SELECT * FROM storage_moves').all(), db.prepare('SELECT * FROM core_operations').all());
      } finally {
        db.close();
      }
    }
    const text = JSON.stringify([seen, journal, tables]);
    assert.ok(text.includes('E2B_MOVE_KEY_ID'), 'the variable names are recorded');
    for (const value of KEY_VALUES) assert.equal(text.includes(value), false, 'a key value leaked');
  });
});
