// The delivery facts every
// adapter uses (src/operations/delivery.ts). The evidence rule: only this operation's own outcome or
// durable record, or a durable site-wide state ruling out any pending refresh, proves a refresh
// complete; time, another operation completing and missing records never do.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { committedFact, durableDeliveryState, isCommitted, provenRefreshComplete, settledFact } from '../../dist/operations/delivery.js';

const SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/operations/delivery.ts');

test('the module has no imports (the dashboard UI bundles it as it is)', async () => {
  assert.deepEqual(ts.preProcessFile(await readFile(SOURCE, 'utf8'), true, true).importedFiles, []);
});

test('committedFact: the publisher result right after it returns', () => {
  assert.equal(committedFact({ state: 'committed' }), 'refresh_pending', 'committed: the final refresh is still to come');
  assert.equal(committedFact({ state: 'done' }), 'refresh_acknowledged');
  assert.equal(committedFact({ state: 'committed', invalidation: 'not_required' }), 'not_required', 'no cache configured');
  assert.equal(committedFact({ state: 'done', invalidation: 'not_required' }), 'not_required');
  assert.equal(committedFact({ state: 'commit_unknown' }), 'commit_unknown', 'a lost commit response is neither success nor failure');
  for (const state of ['noop', 'failed', 'prepared', 'requested', 'aborted']) assert.equal(committedFact({ state }), 'not_committed', state);
  assert.deepEqual(['refresh_pending', 'refresh_acknowledged', 'not_required', 'commit_unknown', 'not_committed'].map(isCommitted), [true, true, true, false, false]);
});

test('settledFact: only this operation\'s own acknowledged refresh upgrades a pending one', () => {
  assert.equal(settledFact({ state: 'committed' }, { state: 'done' }), 'refresh_acknowledged');
  assert.equal(settledFact({ state: 'committed' }, { state: 'pending' }), 'refresh_pending', 'refresh failure / bounded wait ended');
  assert.equal(settledFact({ state: 'committed' }, null), 'refresh_pending', 'not awaited');
  assert.equal(settledFact({ state: 'committed' }, undefined), 'refresh_pending');
  assert.equal(settledFact({ state: 'committed', invalidation: 'not_required' }, { state: 'done' }), 'not_required', 'no cache stays "not required", never "acknowledged"');
  assert.equal(settledFact({ state: 'noop' }, { state: 'done' }), 'not_committed', 'a refresh outcome never turns a no-op into a commit');
  assert.equal(settledFact({ state: 'commit_unknown' }, { state: 'done' }), 'commit_unknown');
});

test('durableDeliveryState: the publisher state database; a missing record is unknown, never delivered', () => {
  assert.equal(durableDeliveryState(null, 0), 'unknown', 'unknown record (another installation, a restored database)');
  assert.equal(durableDeliveryState({ state: 'committed', invalidation: 'pending' }, 0), 'pending');
  assert.equal(durableDeliveryState({ state: 'invalidation_pending', invalidation: 'pending' }, 0), 'pending');
  assert.equal(durableDeliveryState({ state: 'done', invalidation: 'acknowledged' }, 1), 'pending', 'a refresh row still pending wins over the state');
  assert.equal(durableDeliveryState({ state: 'done', invalidation: 'acknowledged' }, 0), 'complete', 'external recovery finished it');
  assert.equal(durableDeliveryState({ state: 'done', invalidation: 'not_required' }, 0), 'not_required');
  assert.equal(durableDeliveryState({ state: 'done', invalidation: null }, 0), 'complete');
  for (const state of ['failed', 'prepared', 'commit_pending', 'commit_unknown', '']) assert.equal(durableDeliveryState({ state, invalidation: null }, 0), 'unknown', state);
});

test('provenRefreshComplete: same commit with a complete durable state, or live moved on with nothing pending site-wide', () => {
  const own = { siteRelease: 'sr_2', generation: 2 };
  const live = (release, generation, state, pendingAll) => ({ release, generation, delivery: { state, pendingAll } });
  assert.deepEqual(provenRefreshComplete(own, live('sr_2', 2, 'complete', 0)), { supersededBy: null }, 'recover --wait finished this commit');
  assert.equal(provenRefreshComplete(own, live('sr_2', 2, 'pending', 1)), null);
  assert.equal(provenRefreshComplete(own, live('sr_2', 2, 'unknown', 0)), null, 'unknown evidence stays unknown');
  assert.equal(provenRefreshComplete(own, live('sr_2', 2, 'not_required', 0)), null, 'the same commit is complete only when acknowledged');
  assert.deepEqual(provenRefreshComplete(own, live('sr_3', 3, 'complete', 0)), { supersededBy: 3 });
  assert.deepEqual(provenRefreshComplete(own, live('sr_3', 3, 'not_required', 0)), { supersededBy: 3 });
});

test('negative: a later publication completing does not complete an earlier one while any refresh is pending; unknown, older or unidentified live proves nothing', () => {
  const own = { siteRelease: 'sr_2', generation: 2 };
  const live = (release, generation, state, pendingAll) => ({ release, generation, delivery: { state, pendingAll } });
  assert.equal(provenRefreshComplete(own, live('sr_3', 3, 'complete', 1)), null, 'the later one is complete, but a refresh (possibly the earlier one\'s) is still pending');
  assert.equal(provenRefreshComplete(own, live('sr_3', 3, 'pending', 0)), null);
  assert.equal(provenRefreshComplete(own, live('sr_3', 3, 'unknown', 0)), null, 'unknown durable state stays unknown');
  assert.equal(provenRefreshComplete(own, live('sr_1', 1, 'complete', 0)), null, 'live rolled back to an older generation: no proof');
  assert.equal(provenRefreshComplete(own, live('sr_other', 2, 'complete', 0)), null, 'same generation, another release: no proof');
  assert.equal(provenRefreshComplete({ siteRelease: null, generation: null }, live('sr_3', 3, 'complete', 0)), null, 'a commit whose release is not known yet');
  assert.equal(provenRefreshComplete({ siteRelease: 'sr_2', generation: null }, live('sr_2', 3, 'complete', 0)), null);
});
