// A storage move of a site whose store holds a media catalog is refused (docs/contracts/media-catalog.md §2.4): the
// plan names the problem, the move is refused before anything is recorded, and the site stays on its storage. A site
// without a catalog still moves. Local SeaweedFS and a local folder, as the other move tests.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { GENESIS_KEY } from '../../dist/catalog/index.js';
import { closeLocalStores, openStore } from '../../dist/store/index.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { deleteTestBucket } from '../store/helpers.js';
import { coreErrorOf } from './helpers.js';
import {
  finished,
  freshBucket,
  ok,
  s3Target,
  seaweed,
  skipStore,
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
  closeLocalStores();
  closeSiteStores();
  for (const bucket of made) await deleteTestBucket({ ...seaweed, bucket }).catch(() => {});
  await fixture?.project.cleanup();
});

describe('a storage move of a site with a media catalog', { skip: skipStore, timeout: 600_000 }, () => {
  test('a site without a catalog moves, as before', async () => {
    const target = s3Target(await freshBucket(made));
    await withCore(fixture.project.file, async (core) => {
      ok(await finished(core, await startMove(core, 'b', target)), 'the move of b');
    });
  });

  test('is refused by the plan and by the move; the site stays where it is', async () => {
    const from = await storeOf(fixture.project.file, 'a');
    const genesis = Buffer.from('{"schema":"catalog-genesis/1"}');
    assert.equal((await openStore(from).putCreateOnly(GENESIS_KEY, genesis)).status, 'created');
    const target = s3Target(await freshBucket(made));
    await withCore(fixture.project.file, async (core) => {
      const plan = await core.sites.moveStoragePlan({ site: 'a', target });
      assert.equal(plan.problem?.code, 'STORAGE_MOVE_CATALOG');
      const input = { site: 'a', target, confirm: 'a', expect: plan.expect };
      const refused = await coreErrorOf(core.sites.moveStorage(input));
      assert.equal(refused.coreError.code, 'STORAGE_MOVE_CATALOG');
      const view = await core.sites.storageMove({ site: 'a' });
      assert.equal(view.move, null, 'no move was recorded');
    });
    assert.deepEqual(await storeOf(fixture.project.file, 'a'), from, 'the site stays on its storage');
  });
});
