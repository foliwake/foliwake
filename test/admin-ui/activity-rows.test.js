// History › Activity as one list (admin-ui/src/screens/activity/activity-rows.ts): recorded operations and
// this admin's jobs, newest first by day; a version link; a failure in what / where / fix, fixed later.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

process.env.TZ = 'Europe/Berlin';
const { activityDays, jobRow, operationRow, plainMessage } = await importSource('screens/activity/activity-rows.ts');

const now = new Date('2026-12-05T12:00:00+01:00');
const op = (over) => ({
  id: 'op_1',
  kind: 'publish',
  site: 'learn',
  state: 'succeeded',
  cancellable: false,
  cancelRequested: false,
  startedAt: '2026-12-05T09:52:00+01:00',
  ...over,
});
const job = (over) => ({
  id: 'job_1',
  site: 'learn',
  kind: 'preview',
  sources: [],
  pages: null,
  state: 'succeeded',
  stage: null,
  cancellable: false,
  startedAt: '2026-12-05T09:48:00+01:00',
  finishedAt: null,
  code: null,
  message: 'Done.',
  steps: [],
  result: null,
  ...over,
});

describe('Activity rows', () => {
  test('a withdrawal and its undoing have one title, which is true of both', () => {
    assert.equal(operationRow(op({ kind: 'withdraw' })).title, 'Changed the withdrawn versions');
  });

  test('what stopped halfway can be finished: a row whose worker is gone, an unknown outcome, a lost commit', () => {
    const gone = operationRow(op({ state: 'running', abandoned: true, stage: 'rebuild' }));
    assert.deepEqual([gone.state, gone.unfinished, gone.stage], ['stopped', true, null]);
    assert.deepEqual(gone.recovery, { kind: 'operation', id: 'op_1' });
    assert.equal(operationRow(op({ state: 'unknown' })).unfinished, true);
    assert.equal(operationRow(op({ state: 'running' })).unfinished, false, 'it runs');
    assert.equal(operationRow(op({})).unfinished, false);
    const result = { state: 'commit_unknown', siteRelease: null, generation: null };
    const lost = jobRow(
      job({ kind: 'publish', state: 'failed', code: 'PUBLISH_COMMIT_UNKNOWN', result, pages: ['help'] }),
    );
    assert.deepEqual(
      [lost.state, lost.unfinished, lost.failure, lost.recovery.kind],
      ['unanswered', true, null, 'commit'],
    );
    assert.deepEqual([lost.title, lost.detail], ['Publication', '1 page'], 'named, not said to be done');
    const failed = jobRow(job({ state: 'failed', code: 'PREVIEW_FAILED' }));
    assert.deepEqual([failed.state, failed.recovery], ['failed', null], 'a failure is an end');
  });

  test('a publication links to the version it made', () => {
    const result = {
      state: 'committed',
      code: null,
      message: null,
      siteRelease: 'sr_8',
      generation: 8,
      previousSiteRelease: 'sr_7',
    };
    const row = operationRow(op({ result }));
    assert.equal(row.title, 'Published');
    assert.deepEqual(row.version, { generation: 8, release: 'sr_8' });
  });

  test('a failure: what without the code, where, the fix; fixed by a later run of the same kind', () => {
    const failed = jobRow(
      job({
        state: 'failed',
        code: 'PREVIEW_FAILED',
        startedAt: '2026-12-05T09:31:00+01:00',
        message: 'PREVIEW_FAILED: a page has no title',
        problems: [
          {
            severity: 'error',
            code: 'X',
            source: 'docs',
            file: 'content/notes.md',
            line: 1,
            page: null,
            url: null,
            message: 'content/notes.md has no title.',
            hint: 'Add title: Notes, then update again.',
            details: null,
            facts: {},
          },
        ],
      }),
    );
    assert.equal(failed.title, 'Preview failed');
    assert.deepEqual(failed.failure, {
      what: 'content/notes.md has no title.',
      where: 'content/notes.md',
      fix: 'Add title: Notes, then update again.',
      code: 'PREVIEW_FAILED',
    });
    const days = activityDays(
      [failed, jobRow(job({ id: 'job_2' })), operationRow(op({ startedAt: '2026-12-04T17:20:00+01:00' }))],
      now,
    );
    assert.deepEqual(
      days.map((d) => [d.label, d.rows.length]),
      [
        ['Today', 2],
        ['Yesterday', 1],
      ],
    );
    assert.equal(days[0].rows[1].fixedAt, '2026-12-05T09:48:00+01:00');
    assert.equal(plainMessage('SOURCE_RATE_LIMITED: slow down (SOURCE_RATE_LIMITED)'), 'slow down');
  });

  test('a running operation keeps its stage and steps; code is marked', () => {
    const row = operationRow(
      op({
        kind: 'code.deploy',
        state: 'running',
        stage: 'rebuild: 1 of 2',
        steps: [{ name: 'fetch', state: 'succeeded' }],
      }),
    );
    assert.equal(row.state, 'running');
    assert.equal(row.stage, 'rebuild: 1 of 2');
    assert.equal(row.code, true);
    assert.equal(row.version, null);
  });
});
