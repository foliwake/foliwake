// The rule of `foliwake operation gc` (src/operations/detail-removal/rule.ts): which finished operations may lose
// their lists, over states, kinds, ages, pending refreshes and the newest releases; and what blocks a whole site.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { intentSaving, syncSaving } from '../../dist/operations/detail-removal/removable-lists.js';
import { DAY_MS, KEPT_REASONS, blockersOf, decide } from '../../dist/operations/detail-removal/rule.js';

const NOW = Date.parse('2026-06-30T12:00:00.000Z');

const fact = (fields = {}) => ({
  table: 'operations',
  id: 'op_a',
  kind: 'preview',
  state: 'done',
  at: NOW - 100 * DAY_MS,
  release: { channel: 'preview', generation: 1 },
  saved: 1000,
  ...fields,
});
const sync = (fields = {}) =>
  fact({ table: 'core_operations', id: 'co_a', kind: 'sync', state: 'succeeded', release: null, ...fields });
const branch = (fields = {}) =>
  fact({ table: 'branch_operations', kind: 'branch_select', release: null, saved: 0, ...fields });
/** A later release of the channel, without lists, so that `fact()` is not the newest one. */
const newer = fact({ id: 'op_newer', release: { channel: 'preview', generation: 9 }, saved: 0 });

function reasonOf(one, { others = [newer], waiting = [], keepDays = 90 } = {}) {
  const { removable, kept } = decide({ facts: [one, ...others], waiting: new Set(waiting), now: NOW }, keepDays);
  if (removable.includes(one)) return 'removable';
  return KEPT_REASONS.find((reason) => kept[reason].includes(one)) ?? 'nothing to remove';
}

describe('which operations may lose their lists', () => {
  test('every state of a publisher operation', () => {
    const expected = {
      requested: 'unclear',
      prepared: 'unclear',
      rebasing: 'unclear',
      commit_pending: 'unclear',
      commit_unknown: 'unclear',
      committed: 'refresh',
      invalidation_pending: 'refresh',
      done: 'removable',
      failed: 'removable',
      conflict: 'removable',
      superseded: 'removable',
      noop: 'removable',
      from_the_future: 'unclear',
      toString: 'unclear',
    };
    for (const [state, reason] of Object.entries(expected)) assert.equal(reasonOf(fact({ state })), reason, state);
  });

  test('every state of a sync', () => {
    const open = ['queued', 'running', 'unknown', 'from_the_future'];
    for (const state of open) assert.equal(reasonOf(sync({ state })), 'unclear', state);
    for (const state of ['succeeded', 'failed', 'cancelled'])
      assert.equal(reasonOf(sync({ state })), 'removable', state);
  });

  test('only syncs, previews and publications have lists, and only when there is something to gain', () => {
    assert.equal(reasonOf(sync({ kind: 'publish' })), 'nothing to remove');
    assert.equal(reasonOf(branch({ saved: 5 })), 'nothing to remove');
    assert.equal(reasonOf(fact({ saved: 0 })), 'nothing to remove');
    for (const kind of ['content_publish', 'site_migration', 'rollback_full', 'code_prepare']) {
      assert.equal(reasonOf(fact({ kind })), 'removable', kind);
    }
  });

  test('the age: a full day short keeps, the exact age goes, a time in the future keeps', () => {
    for (const keepDays of [7, 14, 30, 90]) {
      const aged = (ms) => reasonOf(fact({ at: NOW - keepDays * DAY_MS + ms }), { keepDays });
      assert.equal(aged(1), 'young');
      assert.equal(aged(0), 'removable');
      assert.equal(aged(-1), 'removable');
    }
    assert.equal(reasonOf(fact({ at: NOW + DAY_MS })), 'young');
  });

  test('a pending refresh, or a link to a pending delivery, holds that operation only', () => {
    assert.equal(reasonOf(fact(), { waiting: ['op_a'] }), 'refresh');
    assert.equal(reasonOf(sync(), { waiting: ['co_a'] }), 'refresh');
    assert.equal(reasonOf(fact(), { waiting: ['op_other'] }), 'removable');
  });

  test('the newest release of each channel stays, with all that share its generation', () => {
    const live = (id, generation, more) =>
      fact({ id, kind: 'content_publish', release: { channel: 'live', generation }, ...more });
    assert.equal(reasonOf(fact(), { others: [] }), 'newest');
    assert.equal(reasonOf(fact(), { others: [live('op_l', 50)] }), 'newest');
    assert.equal(reasonOf(live('op_l', 3), { others: [live('op_m', 3)] }), 'newest');
    assert.equal(reasonOf(live('op_l', 3), { others: [live('op_m', 4)] }), 'removable');
    for (const state of ['committed', 'invalidation_pending']) {
      assert.equal(reasonOf(live('op_l', 3), { others: [live('op_m', 4, { state })] }), 'removable', state);
    }
  });

  test('a failed operation with a higher target does not take the place of the newest', () => {
    for (const state of ['failed', 'conflict', 'superseded', 'noop']) {
      const failed = fact({ id: 'op_failed', state, release: { channel: 'preview', generation: 7 } });
      assert.equal(reasonOf(fact(), { others: [failed] }), 'newest', state);
      assert.equal(reasonOf(failed, { others: [fact()] }), 'removable', state);
    }
  });
});

describe('what blocks the whole site', () => {
  const reasons = (...facts) => blockersOf(facts).map(({ reason }) => reason);

  test('finished work of known kinds does not, nor a pending refresh', () => {
    const settled = [fact(), fact({ state: 'committed' }), fact({ state: 'failed', release: null }), sync(), branch()];
    assert.deepEqual(reasons(...settled), []);
    assert.deepEqual(reasons(fact({ kind: 'code_prepare', release: null })), []);
    assert.deepEqual(reasons(fact({ kind: 'recovery_purge', release: null })), []);
  });

  test('unfinished work of every table does', () => {
    for (const state of ['requested', 'prepared', 'rebasing', 'commit_pending', 'commit_unknown']) {
      assert.deepEqual(reasons(fact({ state })), ['unfinished'], state);
    }
    for (const state of ['queued', 'running', 'unknown'])
      assert.deepEqual(reasons(sync({ state })), ['unfinished'], state);
    for (const state of ['requested', 'commit_pending', 'commit_unknown']) {
      assert.deepEqual(reasons(branch({ state })), ['unfinished'], state);
    }
  });

  test('a state or kind this version does not know does, also of work without lists', () => {
    for (const make of [fact, sync, branch]) {
      assert.deepEqual(reasons(make({ state: 'new-state' })), ['unknown-state']);
      assert.deepEqual(reasons(make({ kind: 'new-kind' })), ['unknown-kind']);
      assert.deepEqual(reasons(make({ kind: 'constructor' })), ['unknown-kind']);
    }
  });

  test('a commit that names no release does: the newest one cannot be told', () => {
    assert.deepEqual(reasons(fact({ release: null })), ['missing-evidence']);
  });

  test('a blocker names its operation, and shows a stored value without control characters', () => {
    const [blocker] = blockersOf([fact({ state: `\u001b[31m${'x'.repeat(500)}` })]);
    assert.equal(blocker.operation, 'op_a');
    assert.equal(blocker.detail.includes('\u001b'), false);
    assert.ok(blocker.detail.length < 200);
  });
});

describe('the bytes that a row would lose, net', () => {
  const NOTE = 24;
  const bytes = (value) => Buffer.byteLength(JSON.stringify(value));

  test('an intent loses its six lists and nothing else', () => {
    const kept = { pages: ['a'], retained: [{ page_id: 'b' }], source_pages: ['c'], not_known: ['d'] };
    const lists = {
      snapshot: [{ page_id: 'ä'.repeat(100) }],
      selected: [1],
      preview_selected: [2],
      dialect_basis: { a: 1 },
      redirect_urls: ['/a'],
      linked_files: [3],
    };
    const whole = { ...lists, ...kept };
    assert.equal(intentSaving(JSON.stringify(whole), whole), bytes(whole) - bytes(kept) - NOTE);
    assert.equal(intentSaving(JSON.stringify(kept), kept), 0);
    assert.equal(intentSaving('{"selected":[]}', { selected: [] }), 0);
  });

  test('a sync keeps empty lists and the counts, and all other fields', () => {
    const items = Array.from({ length: 50 }, (_, i) => ({ native_id: `item-${i}` }));
    const scope = {
      mode: 'scoped',
      requested: null,
      listed: 50,
      read: [],
      retained: ['a', 'b'],
      media: { downloaded: 1 },
    };
    const whole = { results: [{ source: 's', items, diagnostics: [{ code: 'X' }], scope }] };
    const removedCounts = { items: 50, scope: { retained: 2 } };
    const reduced = { ...whole.results[0], items: [], scope: { ...scope, retained: [] }, removedCounts };
    assert.equal(syncSaving(JSON.stringify(whole), whole), bytes(whole) - bytes({ results: [reduced] }) - NOTE);
  });

  test('a small sync has nothing to gain; another shape is not the result of a sync', () => {
    const small = { results: [{ items: [] }] };
    assert.equal(syncSaving(JSON.stringify(small), small), 0);
    for (const other of [null, [], {}, { results: {} }, { results: [null] }, { results: [{ items: 3 }] }]) {
      assert.equal(syncSaving(JSON.stringify(other), other), null, JSON.stringify(other));
    }
  });
});
