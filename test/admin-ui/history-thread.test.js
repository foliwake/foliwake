// The words of the History thread (admin-ui/src/screens/history/version-text.ts): a version's day and time,
// what it did, what it touched, and the version that made it live again.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

process.env.TZ = 'Europe/Berlin';
const { dayTime, isLive, liveAgainAs, pageList, versionSubtitle, versionTitle, zoneLabel } = await importSource(
  'screens/history/version-text.ts',
);

const now = new Date('2026-12-05T12:00:00+01:00');
const entry = (over) => ({
  event: 'content_publish',
  pages: [],
  rollbackTo: null,
  generation: 3,
  release: 'sr_3',
  current: false,
  ...over,
});

describe('History thread texts', () => {
  test('times: today, yesterday, a date, another year; the zone once', () => {
    assert.equal(dayTime('2026-12-05T09:52:00+01:00', now), 'today 09:52');
    assert.equal(dayTime('2026-12-04T17:20:00+01:00', now), 'yesterday 17:20');
    assert.equal(dayTime('2026-12-02T15:30:00+01:00', now), '2 Dec 15:30');
    assert.equal(dayTime('2025-12-02T15:30:00+01:00', now), '2 Dec 2025 15:30');
    assert.equal(zoneLabel(now), 'Times in Europe/Berlin (UTC+1)');
  });

  test('what a version did', () => {
    const generations = new Map([['sr_4', 4]]);
    assert.equal(versionTitle(entry({ pages: ['a', 'b', 'c'] }), generations), 'Published 3 pages');
    assert.equal(
      versionTitle(entry({ event: 'rollback_full', rollbackTo: 'sr_4', generation: 6 }), generations),
      'Made version 4 live again',
    );
    assert.equal(
      versionTitle(entry({ event: 'rollback_full', rollbackTo: 'sr_x' }), generations),
      'Made an earlier version live again',
    );
    assert.equal(versionTitle(entry({ event: 'init' }), generations), 'First version');
    assert.equal(versionTitle(entry({ event: 'unpublish', pages: ['a'] }), generations), 'Took 1 page off');
    assert.equal(versionSubtitle(entry({ event: 'rollback_full', generation: 6 }), generations), 'Undid version 5');
    assert.equal(versionSubtitle(entry({ event: 'site_migration' }), generations), 'Every page rebuilt');
    assert.equal(pageList(['a', 'b', 'c', 'd', 'e']), 'a, b, c and 2 more');
  });

  test('a version without pages is not called live, whatever made it; an uncounted one is', () => {
    const empty = (over) => entry({ livePages: 0, current: true, ...over });
    assert.equal(
      versionTitle(empty({ event: 'rollback_full', rollbackTo: 'sr_1' }), new Map()),
      'Took the site offline',
    );
    assert.equal(versionSubtitle(empty({ event: 'init' }), new Map()), 'No pages yet');
    for (const event of ['init', 'site_migration', 'unpublish']) assert.equal(isLive(empty({ event })), false, event);
    for (const livePages of [3, null, undefined]) assert.equal(isLive(empty({ livePages })), true, String(livePages));
  });

  test('a version a later rollback made live again', () => {
    const v3 = entry({});
    const v9 = entry({ release: 'sr_9', generation: 9, event: 'rollback_full', rollbackTo: 'sr_3', current: true });
    assert.equal(liveAgainAs(v3, [v9, v3]), v9);
    assert.equal(liveAgainAs(v3, [{ ...v9, rollbackTo: 'sr_2' }, v3]), null);
    assert.equal(liveAgainAs(v9, [v9, v3]), null, 'the live version itself');
  });
});
