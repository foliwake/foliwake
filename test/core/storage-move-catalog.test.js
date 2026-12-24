// A storage move of a site whose store holds a media catalog is refused (docs/contracts/media-catalog.md §2.4): at
// the plan, at acceptance (also when the catalog appears during the slow checks), at the resume of a stopped move,
// and by the run itself at the switch when the catalog appeared during the copy. The site stays on its storage each
// time. A move whose switch already happened is resumed and retried to its end, though its new storage holds a
// catalog now: one that failed right after its committed checkpoint was recorded, before its sweep began, and one
// that stopped right after its site entry was committed, before that checkpoint. (No test fails a sweep half done.)
// Local SeaweedFS and a local folder, as the other move tests; each fixture has two live sites.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { GENESIS_KEY } from '../../dist/catalog/index.js';
import { moveAcceptTestHooks } from '../../dist/core/sites/storage/move.js';
import { moveTestHooks } from '../../dist/operations/storage-move/run-types.js';
import { closeLocalStores, openStore } from '../../dist/store/index.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { deleteTestBucket } from '../store/helpers.js';
import { coreErrorOf } from './helpers.js';
import {
  finished,
  freshBucket,
  s3Target,
  seaweed,
  skipStore,
  startMove,
  ok,
  storeOf,
  twoLiveSites,
  withCore,
} from './storage-move-site.js';

const made = [];
const fixtures = [];

before(async () => {
  if (skipStore) return;
  for (let n = 0; n < 4; n += 1) fixtures.push(await twoLiveSites(made));
});
after(async () => {
  moveAcceptTestHooks.beforeRecord = undefined;
  moveTestHooks.atPhase = undefined;
  closeLocalStores();
  closeSiteStores();
  for (const bucket of made) await deleteTestBucket({ ...seaweed, bucket }).catch(() => {});
  for (const fixture of fixtures) await fixture.project.cleanup();
});

/** Founds a catalog in the site's current storage, as far as a move can see: genesis is there. */
async function plantCatalog(file, site) {
  const from = await storeOf(file, site);
  const genesis = Buffer.from('{"schema":"catalog-genesis/1"}');
  assert.equal((await openStore(from).putCreateOnly(GENESIS_KEY, genesis)).status, 'created');
  return from;
}

/** Plans and asks for a move, answering the refusal. */
async function refusedMove(core, site, target) {
  const plan = await core.sites.moveStoragePlan({ site, target });
  const input = { site, target, confirm: site, expect: plan.expect };
  return { plan, refused: await coreErrorOf(core.sites.moveStorage(input)) };
}

describe('a storage move of a site with a media catalog', { skip: skipStore, timeout: 900_000 }, () => {
  test('is refused by the plan and by the move; nothing is recorded', async () => {
    const { file } = fixtures[0].project;
    const from = await plantCatalog(file, 'a');
    const target = s3Target(await freshBucket(made));
    await withCore(file, async (core) => {
      const { plan, refused } = await refusedMove(core, 'a', target);
      assert.equal(plan.problem?.code, 'STORAGE_MOVE_CATALOG');
      assert.equal(refused.coreError.code, 'STORAGE_MOVE_CATALOG');
      assert.equal((await core.sites.storageMove({ site: 'a' })).move, null, 'no move was recorded');
    });
    assert.deepEqual(await storeOf(file, 'a'), from, 'the site stays on its storage');
  });

  test('a catalog founded while the move is checked is found right before the move is recorded', async () => {
    const { file } = fixtures[0].project;
    const target = s3Target(await freshBucket(made));
    moveAcceptTestHooks.beforeRecord = () => plantCatalog(file, 'b');
    let refused;
    try {
      refused = await withCore(file, (core) => coreErrorOf(startMove(core, 'b', target)));
    } finally {
      moveAcceptTestHooks.beforeRecord = undefined;
    }
    assert.equal(refused.coreError.code, 'STORAGE_MOVE_CATALOG');
    assert.equal((await withCore(file, (core) => core.sites.storageMove({ site: 'b' }))).move, null);
  });

  test('a stopped move whose storage holds a catalog now is not resumed', async () => {
    const { file } = fixtures[1].project;
    const target = s3Target(await freshBucket(made));
    moveTestHooks.atPhase = async (phase) => {
      if (phase !== 'verified') return;
      const { move } = await withCore(file, (core) => core.sites.storageMove({ site: 'b' }));
      await withCore(file, (core) => core.sites.stopStorageMove({ site: 'b', move: move.id }));
    };
    try {
      await withCore(file, async (core) => finished(core, await startMove(core, 'b', target)));
    } finally {
      moveTestHooks.atPhase = undefined;
    }
    const from = await plantCatalog(file, 'b');
    const { move } = await withCore(file, (core) => core.sites.storageMove({ site: 'b' }));
    assert.equal(move.state, 'stopped');
    const refused = await withCore(file, (core) =>
      coreErrorOf(core.sites.resumeStorageMove({ site: 'b', move: move.id })),
    );
    assert.equal(refused.coreError.code, 'STORAGE_MOVE_CATALOG');
    assert.deepEqual(await storeOf(file, 'b'), from);
  });

  test('a catalog founded during the copy fails the move at its switch; the site stays where it is', async () => {
    const { file } = fixtures[1].project;
    const target = s3Target(await freshBucket(made));
    let from;
    moveTestHooks.atPhase = async (phase) => {
      if (phase === 'converged' && from === undefined) from = await plantCatalog(file, 'a');
    };
    let run;
    try {
      run = await withCore(file, async (core) => finished(core, await startMove(core, 'a', target)));
    } finally {
      moveTestHooks.atPhase = undefined;
    }
    assert.ok(from, 'the catalog was founded during the copy');
    assert.equal(run.state, 'failed', JSON.stringify(run));
    assert.match(JSON.stringify(run.error), /STORAGE_MOVE_CATALOG/);
    assert.deepEqual(await storeOf(file, 'a'), from, 'nothing was switched');
  });

  /**
   * A move of `site` whose run fails once it reaches `phase` (after its switch), with a catalog founded in its new
   * storage then: the request, so that it can be sent again, and the move.
   */
  async function failedAfterSwitch(file, site, phase) {
    const target = s3Target(await freshBucket(made));
    const input = await withCore(file, async (core) => {
      const plan = await core.sites.moveStoragePlan({ site, target });
      return { site, target, confirm: site, expect: plan.expect, idempotencyKey: `post-switch-${site}-${phase}` };
    });
    let failed = false;
    moveTestHooks.atPhase = (reached) => {
      if (reached !== phase || failed) return;
      failed = true;
      throw new Error(`test: the run fails at ${phase}`);
    };
    try {
      await withCore(file, async (core) => finished(core, await core.sites.moveStorage(input)));
    } finally {
      moveTestHooks.atPhase = undefined;
    }
    assert.ok(failed, `the run reached ${phase}`);
    const { move } = await withCore(file, (core) => core.sites.storageMove({ site }));
    assert.equal(move.state, 'failed', JSON.stringify(move));
    await plantCatalog(file, site);
    return { input, move };
  }

  /** The move ended, and the site is on its new storage. */
  async function requireDone(file, site, input) {
    const { move } = await withCore(file, (core) => core.sites.storageMove({ site }));
    assert.equal(move.state, 'done', JSON.stringify(move));
    assert.equal((await storeOf(file, site)).bucket, input.target.bucket, 'the site is on its new storage');
  }

  for (const [index, phase] of [
    [2, 'committed'],
    [3, 'entry-committed'],
  ]) {
    const what =
      phase === 'committed'
        ? 'failed after its committed checkpoint, before its sweep,'
        : 'stopped after its site entry was committed';
    test(`a move that ${what} is resumed, though its new storage holds a catalog`, async () => {
      const { file } = fixtures[index].project;
      const { input, move } = await failedAfterSwitch(file, 'a', phase);
      const resume = (core) => core.sites.resumeStorageMove({ site: 'a', move: move.id });
      ok(await withCore(file, async (core) => finished(core, await resume(core))), 'resume');
      await requireDone(file, 'a', input);
    });

    test(`a move that ${what} is retried by its request, though its new storage holds a catalog`, async () => {
      const { file } = fixtures[index].project;
      const { input } = await failedAfterSwitch(file, 'b', phase);
      ok(await withCore(file, async (core) => finished(core, await core.sites.moveStorage(input))), 'retry');
      await requireDone(file, 'b', input);
    });
  }
});
