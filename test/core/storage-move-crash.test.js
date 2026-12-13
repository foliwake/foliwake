// A storage move whose process dies, at each phase in turn (src/core/operations/recover.ts, verdict.ts,
// src/core/sites/storage/move-recovery.ts): a child process starts or resumes the move and is killed when
// the run reaches the phase; `operations.recover` gives the operation STORAGE_MOVE_INTERRUPTED and marks
// the move failed; publishing the move paused is open again; the next resume goes on from there. Killed
// between the fence and the commit, the site's writes are refused (the fence) and recovery still runs.
// The last resume ends the move with every file in the new storage, byte for byte.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { readStateBinding } from '../../dist/sites/binding-records.js';
import { createCliRuntime } from '../../dist/cli/core-runtime.js';
import { closeCore, createOperatorCaller } from '../../dist/core/index.js';
import { moveRecoveryTestHooks } from '../../dist/core/sites/storage/move-recovery.js';
import { moveTestHooks } from '../../dist/operations/storage-move/run-types.js';
import { closeLocalStores, openStore } from '../../dist/store/index.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { deleteTestBucket } from '../store/helpers.js';
import { coreErrorOf } from './helpers.js';
import {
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
  storeOf,
  twoLiveSites,
  withCore,
} from './storage-move-site.js';

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'storage-move-child.mjs');

/** Runs the child until it is killed at `phase`; answers the operation it started. */
function runUntilKilled(file, mode, input, phase) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [CHILD, file, mode, JSON.stringify(input), phase], (error, stdout, stderr) => {
      if (error?.signal !== 'SIGKILL') return reject(new Error(`not killed at ${phase}: ${stdout}${stderr}`));
      // Killed before the work claimed the row, the child may not have printed the operation yet.
      const first = stdout.split('\n')[0];
      resolve(first ? JSON.parse(first).operation : null);
    });
  });
}

const made = [];
let fixture;

describe('a storage move whose process dies at each phase', { skip: skipStore, timeout: 900_000 }, () => {
  before(async () => {
    fixture = await twoLiveSites(made);
  });
  after(async () => {
    closeLocalStores();
    closeSiteStores();
    for (const bucket of made) await deleteTestBucket({ ...seaweed, bucket }).catch(() => {});
    await fixture?.project.cleanup();
  });

  const file = () => fixture.project.file;

  /** Recovery settles the dead run: its operation, the move row, and publishing open again. */
  async function recoverDead(operationId, site = 'a') {
    return withCore(file(), async (core) => {
      const recovery = await core.operations.recover({ site, waitMs: null });
      const settled = recovery.operations.find((operation) => operation.id === operationId);
      assert.equal(settled?.state, 'failed', 'the dead run is settled');
      assert.equal(settled.error.code, 'STORAGE_MOVE_INTERRUPTED');
      const { move } = await core.sites.storageMove({ site });
      assert.deepEqual(
        [move.state, move.stalled, move.error.code, move.can.resume],
        ['failed', false, 'STORAGE_MOVE_INTERRUPTED', true],
      );
      return move;
    });
  }

  const title = 'killed at copied, verified, final, fenced, committed and swept; each resume goes on; the last ends it';
  test(title, async () => {
    const from = await storeOf(file(), 'a');
    const before = await snapshotOf(from);
    const bucket = await freshBucket(made);
    const target = s3Target(bucket);
    const plan = await withCore(file(), (core) => core.sites.moveStoragePlan({ site: 'a', target }));
    const start = { site: 'a', target, confirm: 'a', expect: plan.expect, pausePublishing: true };

    // Killed during the copy of a move that paused publishing: recovery opens publishing again.
    let operation = await runUntilKilled(file(), 'start', start, 'copied');
    const move = await recoverDead(operation);
    const bindingBytes = async () => (await openStore(s3Config(bucket)).get('site.json')).body.toString('utf8');
    const firstBinding = await bindingBytes();
    const published = await withCore(file(), (core) => previewAndPublish(core, 'a', fixture.project.root));
    assert.ok(published, 'publishing is open again after recovery');

    for (const phase of ['verified', 'final']) {
      operation = await runUntilKilled(file(), 'resume', { site: 'a', move: move.id }, phase);
      await recoverDead(operation);
      assert.equal((await storeOf(file(), 'a')).bucket, from.bucket, `${phase}: the site still uses its storage`);
    }

    operation = await runUntilKilled(file(), 'resume', { site: 'a', move: move.id }, 'fenced');
    const site = await withCore(file(), (_core, runtime) => runtime.siteSettings('a'));
    assert.equal((await readStateBinding(site.stateDir)).storage_target, `${seaweed.endpoint}/${bucket}`, 'fenced');
    const oldFiles = await snapshotOf(from);
    await recoverDead(operation);
    const fenced = await withCore(file(), async (core) => {
      await editContent(fixture.project.root, 'a');
      const status = await core.sites.status({ site: 'a' });
      const accepted = await core.channels.preview({
        site: 'a',
        pages: null,
        expect: { preview: status.preview.site_release },
      });
      return finished(core, accepted);
    });
    assert.equal(fenced.state, 'failed', 'a write with the old settings is refused');
    assert.equal(fenced.error.code, 'SITE_STATE_CONFLICT');
    assert.deepEqual(await snapshotOf(from), oldFiles, 'nothing was written to the old storage');

    for (const phase of ['committed', 'swept']) {
      operation = await runUntilKilled(file(), 'resume', { site: 'a', move: move.id }, phase);
      const after = await recoverDead(operation);
      assert.equal(after.serving, 'to', `${phase}: served from the new storage`);
      assert.equal((await storeOf(file(), 'a')).bucket, bucket);
    }

    const done = await withCore(file(), async (core) =>
      ok(await finished(core, await core.sites.resumeStorageMove({ site: 'a', move: move.id })), 'last resume'),
    );
    assert.equal(done.result.resumed, true);
    assert.equal(await bindingBytes(), firstBinding, 'the resumed runs kept the binding the first one wrote');
    const moved = await snapshotOf(s3Config(bucket));
    for (const [key, sha] of Object.entries(oldFiles)) {
      if (!key.startsWith('refs/')) assert.equal(moved[key], sha, key);
    }
    assert.ok(
      Object.keys(before).every((key) => key in moved),
      'every file of before the move',
    );
    const live = await withCore(file(), (core) => previewAndPublish(core, 'a', fixture.project.root));
    assert.ok(live, 'publishing works after the move');
    const refused = await withCore(file(), (core) =>
      coreErrorOf(core.sites.resumeStorageMove({ site: 'a', move: move.id })),
    );
    assert.equal(refused.coreError.code, 'STORAGE_MOVE_NOT_RESUMABLE', 'a done move is not resumed');
  });

  // The windows between a switch write and its checkpoint: the binding rewritten, `fenced_at` not recorded;
  // the site entry written, `committed_at` not recorded. Recovery and the next run go by the site itself.
  test('killed right after the fence write and right after the commit write, before their checkpoints', async () => {
    const from = await storeOf(file(), 'b');
    const bucket = await freshBucket(made);
    const target = s3Target(bucket);
    const plan = await withCore(file(), (core) => core.sites.moveStoragePlan({ site: 'b', target }));
    const start = { site: 'b', target, confirm: 'b', expect: plan.expect };

    let operation = await runUntilKilled(file(), 'start', start, 'rebound');
    const site = await withCore(file(), (_core, runtime) => runtime.siteSettings('b'));
    assert.equal((await readStateBinding(site.stateDir)).storage_target, `${seaweed.endpoint}/${bucket}`, 'rebound');
    const move = await recoverDead(operation, 'b');
    assert.equal(move.serving, 'from');
    const oldFiles = await snapshotOf(from);
    const fenced = await withCore(file(), async (core) => {
      await editContent(fixture.project.root, 'b');
      const status = await core.sites.status({ site: 'b' });
      const preview = { preview: status.preview.site_release };
      return finished(core, await core.channels.preview({ site: 'b', pages: null, expect: preview }));
    });
    assert.equal(fenced.error?.code, 'SITE_STATE_CONFLICT', 'fenced although the row had not recorded it');

    operation = await runUntilKilled(file(), 'resume', { site: 'b', move: move.id }, 'entry-committed');
    const committed = await recoverDead(operation, 'b');
    assert.equal(committed.serving, 'to', 'recovery records the commit the site entry shows');
    assert.equal((await storeOf(file(), 'b')).bucket, bucket);
    assert.deepEqual(await snapshotOf(from), oldFiles, 'nothing was written to the old storage');

    // Published on the new storage before the resume: the resume goes on from the sweep and keeps it.
    const onTarget = await withCore(file(), (core) => previewAndPublish(core, 'b', fixture.project.root));
    assert.equal((await readJsonKey(s3Config(bucket), 'refs/live.json')).site_release, onTarget);
    const done = await withCore(file(), async (core) => {
      const resumed = await core.sites.resumeStorageMove({ site: 'b', move: move.id });
      return ok(await finished(core, resumed), 'resume after the commit');
    });
    assert.equal(done.result.resumed, true);
    assert.equal((await readJsonKey(s3Config(bucket), 'refs/live.json')).site_release, onTarget, 'not overwritten');
    assert.deepEqual(await snapshotOf(from), oldFiles, 'the old storage is still untouched');
  });

  // Recovery itself stopped between finishing the move's operation and settling its row: the next recovery
  // finds the row by its ended operation and settles it, and Resume goes on.
  test('a recovery that stops before it settles the move row: the next one settles it, Resume goes on', async () => {
    await forgetKeptCopy(file(), 'a');
    const bucket = await freshBucket(made);
    const target = s3Target(bucket);
    const plan = await withCore(file(), (core) => core.sites.moveStoragePlan({ site: 'a', target }));
    const start = { site: 'a', target, confirm: 'a', expect: plan.expect };
    const operation = await runUntilKilled(file(), 'start', start, 'rebound');
    moveRecoveryTestHooks.beforeSettle = () => {
      throw new Error('recovery stopped here');
    };
    try {
      await assert.rejects(withCore(file(), (core) => core.operations.recover({ site: 'a', waitMs: null })));
    } finally {
      moveRecoveryTestHooks.beforeSettle = undefined;
    }
    const stranded = await withCore(file(), async (core) => ({
      operation: await core.operations.get({ site: 'a', id: operation }),
      move: (await core.sites.storageMove({ site: 'a' })).move,
    }));
    assert.equal(stranded.operation.state, 'failed', 'the operation was finished');
    assert.deepEqual([stranded.move.state, stranded.move.stalled], ['failed', true], 'its row was not settled');

    const move = await withCore(file(), async (core) => {
      await core.operations.recover({ site: 'a', waitMs: null });
      return (await core.sites.storageMove({ site: 'a' })).move;
    });
    assert.deepEqual([move.state, move.stalled, move.error.code], ['failed', false, 'STORAGE_MOVE_INTERRUPTED']);
    const done = await withCore(file(), async (core) => {
      const resumed = await core.sites.resumeStorageMove({ site: 'a', move: move.id });
      return ok(await finished(core, resumed), 'resume');
    });
    assert.equal(done.result.resumed, true);
    assert.equal((await storeOf(file(), 'a')).bucket, bucket);
  });

  // A recovery finds a dead run, and before it settles the row, a resume settles it and starts a new run.
  // The recovery must leave the live run alone (its row and its publishing hold).
  test('a recovery that overlaps a resume leaves the resumed, live run alone', async () => {
    await forgetKeptCopy(file(), 'a');
    const target = s3Target(await freshBucket(made));
    const plan = await withCore(file(), (core) => core.sites.moveStoragePlan({ site: 'a', target }));
    const start = { site: 'a', target, confirm: 'a', expect: plan.expect, pausePublishing: true };
    const dead = await runUntilKilled(file(), 'start', start, 'copied');
    const moveId = await withCore(file(), async (core) => (await core.sites.storageMove({ site: 'a' })).move.id);

    // The resumed run waits at `copied` until the test lets it go; its runtime stays open meanwhile.
    let reached;
    const atCopied = new Promise((resolve) => (reached = resolve));
    let letGo;
    const gate = new Promise((resolve) => (letGo = resolve));
    moveTestHooks.atPhase = async (phase) => {
      if (phase !== 'copied') return;
      reached();
      await gate;
    };
    const runtime = createCliRuntime({ configFile: file(), contentFolder: null, debug: false });
    const resumer = createOperatorCaller(runtime);
    let resumed = null;
    let entered = false;
    moveRecoveryTestHooks.afterSelect = async () => {
      if (entered) return;
      entered = true;
      resumed = await resumer.sites.resumeStorageMove({ site: 'a', move: moveId });
      await atCopied;
    };
    try {
      await withCore(file(), (core) => core.operations.recover({ site: 'a', waitMs: null }));
      const now = await withCore(file(), async (core) => ({
        move: (await core.sites.storageMove({ site: 'a' })).move,
        operation: await core.operations.get({ site: 'a', id: resumed.id }),
      }));
      assert.notEqual(resumed.id, dead);
      assert.equal(now.operation.state, 'running');
      assert.deepEqual([now.move.state, now.move.operation], ['running', resumed.id], 'the live run is left alone');
      const held = await withCore(file(), async (core) => {
        await editContent(fixture.project.root, 'a');
        const status = await core.sites.status({ site: 'a' });
        const preview = core.channels.preview({
          site: 'a',
          pages: null,
          expect: { preview: status.preview.site_release },
        });
        return (await coreErrorOf(preview)).coreError.code;
      });
      assert.equal(held, 'STORAGE_MOVE_IN_PROGRESS', 'its publishing hold stands');
    } finally {
      moveRecoveryTestHooks.afterSelect = undefined;
      letGo();
    }
    try {
      ok(await resumer.operations.wait({ site: 'a', id: resumed.id, until: 'commit', timeoutMs: 600_000 }), 'resumed');
    } finally {
      moveTestHooks.atPhase = undefined;
      await closeCore(runtime);
    }
  });

  // The process died after the operation was admitted and before it claimed the move row: the operation
  // still says `running`, but its process is gone. Status offers Resume, and Resume admits a new operation.
  test('killed after the admission, before the claim: Resume makes progress', async () => {
    await forgetKeptCopy(file(), 'a');
    const target = s3Target(await freshBucket(made));
    const plan = await withCore(file(), (core) => core.sites.moveStoragePlan({ site: 'a', target }));
    const start = { site: 'a', target, confirm: 'a', expect: plan.expect };
    await runUntilKilled(file(), 'start', start, 'before-claim');
    const done = await withCore(file(), async (core) => {
      const { move } = await core.sites.storageMove({ site: 'a' });
      const dead = await core.operations.get({ site: 'a', id: move.operation });
      assert.equal(dead.state, 'running', 'the admitted operation, its process gone');
      assert.deepEqual([move.state, move.stalled, move.can.resume], ['failed', true, true]);
      const resumed = await core.sites.resumeStorageMove({ site: 'a', move: move.id });
      assert.notEqual(resumed.id, dead.id, 'a new admission');
      return ok(await finished(core, resumed), 'resume');
    });
    assert.equal(done.result.resumed, false, 'the first run that claimed the move');
    assert.equal((await storeOf(file(), 'a')).bucket, target.bucket);
  });

  // The same window on a replacement admission: a claimed run failed, a resume was killed before its new
  // operation claimed the row. The next Resume settles that dead admission itself and the move ends.
  test('killed before the claim of a replacement admission: the next Resume settles it and goes on', async () => {
    await forgetKeptCopy(file(), 'a');
    const target = s3Target(await freshBucket(made));
    const plan = await withCore(file(), (core) => core.sites.moveStoragePlan({ site: 'a', target }));
    const start = { site: 'a', target, confirm: 'a', expect: plan.expect };
    const claimed = await runUntilKilled(file(), 'start', start, 'copied');
    const move = await recoverDead(claimed);
    await runUntilKilled(file(), 'resume', { site: 'a', move: move.id }, 'before-claim');
    const done = await withCore(file(), async (core) => {
      const journal = (await core.operations.list({ site: 'a', limit: 200 })).operations;
      const dead = journal.find((op) => op.kind === 'site.move-storage' && op.state === 'running');
      assert.ok(dead && dead.id !== claimed, 'the replacement admission, never claimed');
      assert.equal(dead.state, 'running', 'its process is gone, its row still says running');
      const resumed = await core.sites.resumeStorageMove({ site: 'a', move: move.id });
      assert.ok(![claimed, dead.id].includes(resumed.id), 'a new admission');
      return ok(await finished(core, resumed), 'resume without an explicit recovery');
    });
    assert.equal(done.result.resumed, true);
    assert.equal((await storeOf(file(), 'a')).bucket, target.bucket);
  });
});
