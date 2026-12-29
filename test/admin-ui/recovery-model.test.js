// What the dashboard offers to finish and what it says came of it (admin-ui/src/recovery/target.ts, outcome.ts,
// words.ts): which commits may still go live, the engine's record of a commit, and one text per outcome.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

process.env.TZ = 'Europe/Berlin';
const { commitOf, commitOfJob, keyOf, mayGoLive } = await importSource('recovery/target.ts');
const outcomes = await importSource('recovery/outcome.ts');
const { cacheOutcome, commitOutcome, mayRetry, operationOutcome, refusalOutcome } = outcomes;
const { goesLiveText } = await importSource('recovery/words.ts');
const { isActive, isStopped } = await importSource('operation-state.ts');

const commit = (over) => ({
  operation_id: 'op_1',
  kind: 'content_publish',
  state: 'commit_unknown',
  pages: ['help'],
  created_at: '2026-12-05T10:00:05.000Z',
  message: null,
  generation: null,
  ...over,
});
const status = (operations, generation = 4) => ({
  site: 'learn',
  live: { generation, site_release: 'sr_4' },
  operations,
});
const job = {
  id: 'job_1',
  kind: 'publish',
  startedAt: '2026-12-05T10:00:00.000Z',
  finishedAt: '2026-12-05T10:00:30.000Z',
};
const operation = (over) => ({ id: 'co_1', kind: 'rollback', site: 'learn', state: 'succeeded', ...over });
const answer = (over = {}) => ({
  site: 'learn',
  operations: [],
  engine: {
    interrupted: 0,
    branches: 0,
    cacheRefresh: { state: 'done', processed: 0, pending: 0, held: 0, reason: null, ...over },
    live: { generation: 4, siteRelease: 'sr_4' },
  },
});

describe('what stopped halfway', () => {
  test('a row whose worker is gone is stopped, not running; so is one whose outcome is unknown', () => {
    assert.deepEqual([isActive({ state: 'running' }), isStopped({ state: 'running' })], [true, false]);
    const gone = { state: 'running', abandoned: true };
    assert.deepEqual([isActive(gone), isStopped(gone)], [false, true]);
    assert.deepEqual([isActive({ state: 'unknown' }), isStopped({ state: 'unknown' })], [false, true]);
    assert.equal(isStopped({ state: 'failed' }), false, 'a failure is an end');
  });

  test('only a commit on its way to live may still go live: not a preview, not one that ended or never was sent', () => {
    const all = [
      commit({ operation_id: 'publish' }),
      commit({ operation_id: 'rollback', kind: 'rollback_full', state: 'commit_pending' }),
      commit({ operation_id: 'preview', kind: 'preview' }),
      commit({ operation_id: 'done', state: 'done' }),
      commit({ operation_id: 'prepared', state: 'prepared' }),
      commit({ operation_id: 'failed', state: 'failed' }),
    ];
    assert.deepEqual(
      mayGoLive(status(all)).map((c) => c.operation_id),
      ['publish', 'rollback'],
    );
  });

  test('the engine record of a job’s commit: of its channel, made while it ran', () => {
    const target = commitOfJob(job);
    assert.equal(keyOf(target), 'commit:job_1');
    const all = [
      commit({ operation_id: 'before', created_at: '2026-12-05T09:59:59.000Z' }),
      commit({ operation_id: 'own' }),
      commit({ operation_id: 'preview', kind: 'preview' }),
      commit({ operation_id: 'after', created_at: '2026-12-05T10:01:00.000Z' }),
    ];
    assert.equal(commitOf(status(all), target).operation_id, 'own');
    assert.equal(commitOf(status(all), commitOfJob({ ...job, kind: 'preview' })).operation_id, 'preview');
    assert.equal(commitOf(status([]), target), null);
  });

  test('the confirmation names what may go live, with its pages and when it started', () => {
    const now = new Date();
    const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10, 14).toISOString();
    const two = commit({ pages: ['help', 'about'], created_at: at });
    assert.equal(goesLiveText(two), 'Publication of 2 pages: help, about (started today 10:14)');
    const many = commit({ kind: 'unpublish', pages: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], created_at: at });
    assert.equal(goesLiveText(many), 'Taking 7 pages off live: a, b, c, d, e and 2 more (started today 10:14)');
    const back = commit({ kind: 'rollback_full', pages: [], created_at: at });
    assert.equal(goesLiveText(back), 'An earlier version made live again (started today 10:14)');
  });
});

describe('what came of it', () => {
  test('an operation: went through, did not, still unknown, runs, settled by somebody before', () => {
    const through = operationOutcome(operation({ result: { generation: 5 } }), true);
    assert.deepEqual([through.kind, through.text], ['done', 'Finished: it had gone through. Live is version 5.']);
    const failed = operationOutcome(
      operation({ state: 'failed', error: { code: 'NOT_STARTED', message: 'It stopped before it changed anything.' } }),
      true,
    );
    assert.equal(failed.text, 'Finished: it did not go through. It stopped before it changed anything.');
    assert.match(failed.next, /not started again/);
    assert.equal(mayRetry(failed), false, 'closed: nothing is left to finish');
    const unknown = operationOutcome(operation({ state: 'unknown' }), true);
    assert.deepEqual([unknown.kind, mayRetry(unknown)], ['failed', true]);
    assert.match(unknown.next, /Check the storage/);
    assert.equal(operationOutcome(operation({ state: 'running' }), false).kind, 'nothing');
    const before = operationOutcome(operation({}), false);
    assert.equal(before.kind, 'nothing');
    assert.match(before.text, /^It was finished already/);
  });

  test('the cache update: complete, nothing waiting, refused by the cache, no cache to send it to', () => {
    assert.equal(cacheOutcome(answer({ processed: 2 })).text, 'Cache update complete. Live is version 4.');
    assert.equal(cacheOutcome(answer()).kind, 'nothing');
    const refused = cacheOutcome(answer({ state: 'pending', pending: 1, reason: 'the cache purge failed: 503' }));
    assert.equal(refused.kind, 'failed');
    assert.match(refused.text, /not complete yet: the cache purge failed: 503\.$/);
    const held = cacheOutcome(answer({ state: 'pending', pending: 2, held: 2, reason: 'held' }));
    assert.match(held.text, /no cache, or no purge token/);
    assert.match(held.next, /Settings › Addresses & access/);
  });

  test('a commit of this server: live, not live, still open', () => {
    const target = commitOfJob(job);
    const live = commitOutcome(status([commit({ state: 'done' })], 5), target, true);
    assert.deepEqual([live.kind, live.text], ['done', 'Finished: it went live. Live is version 5.']);
    const not = commitOutcome(status([commit({ state: 'failed' })]), target, true);
    assert.equal(not.text, 'Finished: it did not go live. Live is version 4.');
    assert.match(not.next, /start it again/);
    assert.equal(commitOutcome(status([commit()]), target, true).kind, 'failed');
    assert.equal(commitOutcome(status([commit({ state: 'done' })]), target, false).kind, 'nothing');
  });

  test('a busy site is refused as busy, everything else with its reason and the next step', () => {
    const busy = refusalOutcome({ code: 'STATE_LOCKED', message: 'held by pid 1 on elsewhere' });
    assert.equal(busy.kind, 'busy');
    assert.match(busy.text, /nothing was changed/);
    const down = refusalOutcome({ code: 'STORE_UNAVAILABLE', message: 'The storage did not answer' });
    assert.equal(down.text, 'It could not be finished. The storage did not answer.');
    assert.ok(down.next);
    assert.match(refusalOutcome({ code: 'ROLE_FORBIDS', message: 'x' }).text, /Your role does not allow this/);
  });
});
