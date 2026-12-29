// What the dashboard offers to finish and what it says came of it (admin-ui/src/recovery/target.ts, outcome.ts,
// words.ts): each text rests on the engine's record of that very target, and without one it is not known.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

process.env.TZ = 'Europe/Berlin';
const { cacheOf, commitOf, commitOfJob, keyOf, mayGoLive } = await importSource('recovery/target.ts');
const outcomes = await importSource('recovery/outcome.ts');
const { cacheOutcome, commitOutcome, isSettled, mayRetry, operationOutcome, provenCache, refusalOutcome } = outcomes;
const { goesLiveText, unnamedPages } = await importSource('recovery/words.ts');
const { unknownPreview } = await importSource('publication-state.ts');
const { isActive, isStopped } = await importSource('operation-state.ts');

const commit = (over) => ({
  operation_id: 'op_1',
  kind: 'content_publish',
  state: 'commit_unknown',
  pages: ['help'],
  created_at: '2026-12-05T10:00:05.000Z',
  message: null,
  generation: null,
  site_release: null,
  rollback_to: null,
  code_release: null,
  source_revision: null,
  ...over,
});
const status = (operations) => ({ site: 'learn', live: { generation: 4, site_release: 'sr_4' }, operations });
const job = (operationId = 'op_1') => ({ id: 'job_1', kind: 'publish', result: { operationId } });
const operation = (over) => ({ id: 'co_1', kind: 'rollback', site: 'learn', state: 'succeeded', ...over });
const live = (over = {}, delivery = {}) => ({
  release: 'sr_4',
  generation: 4,
  delivery: { state: 'complete', pendingAll: 0, ...delivery },
  ...over,
});
const answer = (over = {}) => ({
  engine: { cacheRefresh: { state: 'done', processed: 2, pending: 0, held: 0, reason: null, ...over } },
});

describe('what stopped halfway', () => {
  test('a row whose claim ran out seems stopped, not running; so does one whose outcome is unknown', () => {
    assert.deepEqual([isActive({ state: 'running' }), isStopped({ state: 'running' })], [true, false]);
    const gone = { state: 'running', abandoned: true };
    assert.deepEqual([isActive(gone), isStopped(gone)], [false, true]);
    assert.deepEqual([isActive({ state: 'unknown' }), isStopped({ state: 'unknown' })], [false, true]);
    assert.equal(isStopped({ state: 'failed' }), false, 'a failure is an end');
  });

  test('only a commit on its way to live may go live: no preview, none that ended or never was sent', () => {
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

  test('a commit is found by the engine’s ID, never by when it ran; a cache update by its release', () => {
    const all = [commit({ operation_id: 'op_later', kind: 'code_prepare', state: 'done' }), commit()];
    assert.equal(commitOf(status(all), commitOfJob(job())).operation_id, 'op_1');
    assert.equal(commitOf(status(all), commitOfJob({ ...job(), result: null })), null);
    const keys = [cacheOf({ release: 'sr_4', generation: 4 }), cacheOf({ release: 'sr_5', generation: 5 })].map(keyOf);
    assert.notEqual(keys[0], keys[1], 'a later publication is another cache update');
  });
});

describe('the confirmation names what goes live', () => {
  const now = new Date();
  const at = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10, 14).toISOString();
  const made = commit({ operation_id: 'op_0', state: 'done', site_release: 'sr_2', generation: 2 });
  const code = commit({
    operation_id: 'op_c',
    state: 'done',
    code_release: 'cd_1111111122',
    source_revision: 'git:7af01c2ffffff',
  });
  const text = (over) => goesLiveText(commit({ created_at: at, pages: [], ...over }), status([made, code]));

  test('publication and unpublish: the pages', () => {
    const two = text({ pages: ['help', 'about'] });
    assert.equal(two, 'Publication of 2 pages: help, about (started today 10:14)');
    assert.equal(text({}), 'Publication of redirects only (started today 10:14)');
    const many = text({ kind: 'unpublish', pages: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] });
    assert.equal(many, 'Taking off live 7 pages: a, b, c, d, e and 2 more (started today 10:14)');
  });

  test('redirects that go live with it are named, also beside pages and for every other change', () => {
    const redirects = true;
    assert.equal(
      text({ pages: ['help'], redirects }),
      'Publication of 1 page: help, and redirects (started today 10:14)',
    );
    assert.equal(text({ redirects }), 'Publication of redirects only (started today 10:14)');
    assert.match(text({ kind: 'rollback_full', rollback_to: 'sr_2', redirects }), /, with a change of redirects \(/);
    assert.doesNotMatch(text({ pages: ['help'] }), /redirects/);
  });

  test('a line that names only the first pages comes with all of them', () => {
    const pages = ['a', 'b', 'c', 'd', 'e', 'f'];
    assert.deepEqual(unnamedPages(commit({ pages })), pages);
    assert.equal(unnamedPages(commit({ pages: pages.slice(1) })), null, 'the line names them all');
    assert.equal(unnamedPages(commit({ kind: 'code_release', pages })), null, 'the line is not about pages');
  });

  test('a rollback: to which version', () => {
    const known = text({ kind: 'rollback_full', rollback_to: 'sr_2' });
    assert.match(known, /^Making version 2 live again, its pages and its code/);
    const unknown = text({ kind: 'rollback_full', rollback_to: `sr_${'a'.repeat(32)}` });
    assert.match(unknown, /^Making version sr_aaaaaaaa live again/);
  });

  test('code: its commit; a migration: the code and every page with it', () => {
    const release = text({ kind: 'code_release', source_revision: 'git:abcdef1234567' });
    assert.match(release, /^New site code abcdef1 for every live page/);
    const back = text({ kind: 'rollback_code', rollback_to: 'cd_1111111122' });
    assert.match(back, /^Earlier site code 7af01c2 for every live page/);
    const migration = text({ kind: 'site_migration', source_revision: 'git:abcdef1234567' });
    assert.match(migration, /^New site code abcdef1, and every page of the site as prepared with it/);
  });
});

describe('what came of an operation', () => {
  test('only what changes live names a version of live', () => {
    const through = operationOutcome(operation({ result: { state: 'done', generation: 5 } }));
    assert.deepEqual([through.kind, through.text], ['done', 'It went live as version 5.']);
    const result = { state: 'done', generation: 9 };
    const texts = ['preview', 'branches.update', 'code.prepare', 'sync'].map(
      (kind) => operationOutcome(operation({ kind, result })).text,
    );
    assert.deepEqual(texts, [
      'The preview was updated.',
      'The branch preview was updated.',
      'The code was prepared.',
      'The source was updated.',
    ]);
  });

  test('a publication that did not go live says so; a closed deploy does not, for its code may be live', () => {
    const error = { code: 'NOT_STARTED', message: 'It stopped before it changed anything.' };
    const failed = operationOutcome(operation({ state: 'failed', error }));
    assert.equal(failed.text, 'It did not go live. It stopped before it changed anything.');
    assert.match(failed.next, /not started again/);
    assert.equal(mayRetry(failed), false, 'closed: nothing is left to finish');
    const deploy = operationOutcome(operation({ kind: 'code.deploy', state: 'failed', error }));
    assert.match(deploy.text, /^It was closed before its end\./);
    assert.match(deploy.next, /Code shows what is live/);
  });

  test('still unknown, or left alone by the recovery: not settled', () => {
    const unknown = operationOutcome(operation({ state: 'unknown' }));
    assert.deepEqual([unknown.kind, mayRetry(unknown)], ['failed', true]);
    const alone = operationOutcome(operation({ state: 'running', abandoned: true }));
    assert.match(alone.text, /^It was left alone: it may still be running/);
    assert.equal(isSettled(alone), false);
  });
});

describe('what came of a commit of this server', () => {
  const target = commitOfJob(job());
  test('live as its recorded version, not live with the reason, still open', () => {
    const went = commitOutcome(status([commit({ state: 'done', generation: 5 })]), target);
    assert.deepEqual([went.kind, went.text], ['done', 'It went live as version 5.']);
    const not = commitOutcome(status([commit({ state: 'failed', message: 'Live moved on' })]), target);
    assert.equal(not.text, 'It did not go live. Live moved on.');
    assert.equal(commitOutcome(status([commit()]), target).kind, 'failed');
  });

  test('without a record it is not known, however well something else ended', () => {
    const other = commit({ operation_id: 'op_2', kind: 'code_prepare', state: 'done' });
    const outcome = commitOutcome(status([other]), target);
    assert.deepEqual([outcome.kind, isSettled(outcome), mayRetry(outcome)], ['unknown', false, false]);
    assert.match(outcome.text, /not known/);
  });
});

describe('what came of a cache update', () => {
  const own = cacheOf({ release: 'sr_4', generation: 4 });
  test('complete only by the record of that release', () => {
    assert.equal(cacheOutcome(own, live(), answer()).text, 'Cache update complete for version 4.');
    const pending = live({}, { state: 'pending', pendingAll: 1 });
    assert.equal(provenCache(own, pending), null);
    const without = cacheOutcome(own, live({}, { state: 'unknown' }), answer());
    assert.equal(without.kind, 'unknown');
    assert.match(without.text, /not known whether the cache has version 4/);
  });

  test('another release that is complete proves nothing while any refresh waits', () => {
    const next = { release: 'sr_5', generation: 5 };
    assert.equal(provenCache(own, live(next, { pendingAll: 1 })), null);
    assert.match(provenCache(own, live(next)).text, /^Live has moved on to version 5/);
  });

  test('refused by the cache, or no cache to send it to', () => {
    const waits = live({}, { state: 'pending', pendingAll: 1 });
    const refused = cacheOutcome(own, waits, answer({ state: 'pending', pending: 1, reason: 'the purge failed: 503' }));
    assert.equal(refused.text, 'The cache update is not complete yet: the purge failed: 503.');
    const held = cacheOutcome(own, waits, answer({ state: 'pending', pending: 2, held: 2 }));
    assert.match(held.text, /no cache, or no purge token/);
  });
});

test('«nothing was changed» only where the engine refused before anything; else part may be done', () => {
  const busy = refusalOutcome({ code: 'STATE_LOCKED', message: 'held by pid 1 on elsewhere' });
  assert.equal(busy.kind, 'busy');
  assert.match(busy.text, /nothing was changed/);
  assert.match(refusalOutcome({ code: 'ROLE_FORBIDS', message: 'x' }).text, /Your role does not allow this/);
  for (const code of ['RECOVERY_INCOMPLETE', 'STORE_UNAVAILABLE', 'BUSY']) {
    const outcome = refusalOutcome({ code, message: 'The storage did not answer' });
    assert.equal(outcome.text, 'It is not finished. The storage did not answer.');
    assert.match(outcome.next, /Part of it may be done/);
  }
});

describe('the last preview update', () => {
  const result = { state: 'commit_unknown', operationId: 'op_1' };
  const [startedAt, finishedAt] = ['2026-12-05T10:00:00.000Z', '2026-12-05T10:01:00.000Z'];
  const job = { id: 'job_1', kind: 'preview', state: 'failed', startedAt, finishedAt, result };
  const attempt = (origin, at) => ({ origin, at, outcome: 'failed' });

  test('without an answer it is not known, until a newer one is recorded by somebody else', () => {
    assert.equal(unknownPreview([job], null), job);
    assert.equal(unknownPreview([job], attempt('dashboard', finishedAt)), job);
    assert.equal(unknownPreview([job], attempt('recorded', '2026-12-05T10:05:00.000Z')), null);
  });

  test('a recorded one from before it changes nothing, and neither does an older job', () => {
    assert.equal(unknownPreview([job], attempt('recorded', '2026-12-05T09:00:00.000Z')), job);
    const newer = { ...job, id: 'job_2', state: 'succeeded', result: { state: 'done' } };
    assert.equal(unknownPreview([newer, job], null), null);
  });
});
