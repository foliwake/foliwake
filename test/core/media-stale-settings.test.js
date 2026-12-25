// A change made with the settings of a storage the site has left (docs/contracts/media-catalog.md §2.4): from the
// fence of a storage move on it is refused as STORAGE_MOVED, retryable, with nothing sent, whichever procedure makes it
// and whatever is left of the old storage; with the settings read again it goes on. A binding that is no move keeps its
// own error. A real move of a real site to the local SeaweedFS.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';

import { createCaller } from '../../dist/core/index.js';
import { moveTestHooks } from '../../dist/operations/storage-move/run-types.js';
import { stateBindingPath, stateBindingRecord } from '../../dist/sites/binding-records.js';
import { fileBucketRoot } from '../../dist/sites/storage-config.js';
import { closeSiteStores } from '../../dist/sites/store/open.js';
import { bucketAdmin } from '../../dist/store/bucket-admin.js';
import { closeLocalStores } from '../../dist/store/index.js';
import { deleteTestBucket } from '../store/helpers.js';
import { fileOf, grantOf, newRequest } from './media-site.js';
import {
  finished,
  freshBucket,
  ok,
  s3Target,
  seaweed,
  skipStore,
  startMove,
  twoLiveSites,
  withCore,
} from './storage-move-site.js';

const made = [];
let fixture;
let stale;

const change = () => ({ site: 'a', request: newRequest(), item: 'any/item', rev: 1 });
const file = fileOf(Buffer.from('a picture'));
const CHANGES = {
  create: () => ({ site: 'a', request: newRequest(), path: 'any/item', file }),
  addVersion: () => ({ ...change(), file }),
  edit: () => ({ ...change(), title: 'Other' }),
  move: () => ({ ...change(), to: 'any/other' }),
};

/** What each change is refused with by core whose settings are `settings`, or those read now. */
const refusals = (settings = null) =>
  withCore(fixture.project.file, async (_core, runtime) => {
    const siteSettings = settings === null ? runtime.siteSettings : async () => settings;
    const { media } = createCaller({ ...runtime, siteSettings }, { grant: grantOf('author') });
    const refused = {};
    for (const [name, inputOf] of Object.entries(CHANGES)) {
      refused[name] = await media[name](inputOf()).then(
        () => 'answered',
        ({ coreError }) => `${coreError.code}${coreError.retryable ? ', retryable' : ''}`,
      );
    }
    return refused;
  });

const each = (what) => Object.fromEntries(Object.keys(CHANGES).map((name) => [name, what]));
const MOVED = each('STORAGE_MOVED, retryable');
const NOTHING_THERE = { ...each('MEDIA_ITEM_UNKNOWN'), create: 'MEDIA_FILE_NOT_STORED' };
/** The phases of the switch after its fence. */
const FENCED = ['rebound', 'fenced', 'entry-committed'];

describe('a change with the settings of a storage the site left', { skip: skipStore, timeout: 600_000 }, () => {
  const seen = {};
  before(async () => {
    fixture = await twoLiveSites(made);
    stale = await withCore(fixture.project.file, (_core, runtime) => runtime.siteSettings('a'));
    seen.before = await refusals(stale);
    moveTestHooks.atPhase = async (phase) => {
      if (FENCED.includes(phase)) seen[phase] = await refusalsUnderSwitch();
    };
    const target = s3Target(await freshBucket(made));
    const move = async (core) => finished(core, await startMove(core, 'a', target));
    ok(await withCore(fixture.project.file, move), 'move');
    moveTestHooks.atPhase = undefined;
  });
  after(async () => {
    moveTestHooks.atPhase = undefined;
    closeLocalStores();
    closeSiteStores();
    for (const bucket of made) await deleteTestBucket({ ...seaweed, bucket }).catch(() => {});
    await fixture?.project.cleanup();
  });

  /** The switch holds the lease here: what is refused before a lease is asked for answers at once. */
  const refusalsUnderSwitch = () => refusals({ ...stale, lockWaitMs: 100 });

  test("before the move the storage is the site's", () => assert.deepEqual(seen.before, NOTHING_THERE));

  for (const phase of FENCED) {
    test(`at "${phase}" of the switch`, () => assert.deepEqual(seen[phase], MOVED));
  }

  test('after the move, and with settings read again', async () => {
    assert.deepEqual(await refusals(stale), MOVED);
    assert.deepEqual(await refusals(), NOTHING_THERE);
  });

  test('when the old storage names nobody, and when it is gone', async () => {
    await bucketAdmin(stale.store).remove(['site.json']);
    assert.deepEqual(await refusals(stale), MOVED);
    closeLocalStores();
    await rm(fileBucketRoot(stale.store.endpoint, stale.store.bucket), { recursive: true });
    assert.deepEqual(await refusals(stale), MOVED);
  });

  test('a state of another site, a damaged binding and none keep their errors', async () => {
    const binding = stateBindingPath(stale.stateDir);
    const other = { site: 'z', storageTarget: 'file:///elsewhere', createdAt: '2026-01-05T09:00:00Z' };
    await writeFile(binding, JSON.stringify(stateBindingRecord(other)));
    assert.deepEqual(await refusals(), each('SITE_STATE_CONFLICT'));
    await writeFile(binding, '{');
    assert.deepEqual(await refusals(), each('SITE_STATE_CONFLICT'));
    await rm(binding);
    assert.deepEqual(await refusals(), each('SITE_NOT_ADOPTED'));
  });
});
