// Why Pages cannot publish now (admin-ui/src/screens/pages/blocked-reasons.ts, §5): the server's evidence,
// the running jobs and this tab's selection, in that order.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

const { blockedReasons, staleSelectedSources } = await importSource('screens/pages/blocked-reasons.ts');

const view = (blocked = [], preview = { release: 'p1' }) => ({ blocked, preview });
const facts = (extra = {}) => ({
  site: { problem: undefined },
  view: view(),
  runningPreview: null,
  runningPublish: null,
  selected: ['a'],
  cleared: false,
  staleSelected: [],
  ...extra,
});
const codes = (reasons) => reasons.map((r) => r.code);

describe('blocked reasons', () => {
  test('nothing blocks a selection on a read preview', () => {
    assert.deepEqual(blockedReasons(facts()), []);
  });

  test('an unread preview says so, unless the site itself has a problem', () => {
    assert.deepEqual(codes(blockedReasons(facts({ view: null }))), ['NOT_READ']);
    assert.deepEqual(codes(blockedReasons(facts({ view: null, site: { problem: { code: 'X', message: 'x' } } }))), []);
  });

  test('the server says why; running jobs are told from this tab’s own state', () => {
    const server = [
      { code: 'SNAPSHOT_CHANGED', message: 'm', action: 'a', evidence: {} },
      { code: 'PREVIEW_RUNNING', message: 'm', action: 'a', evidence: {} },
      { code: 'PUBLISH_RUNNING', message: 'm', action: 'a', evidence: {} },
    ];
    assert.deepEqual(codes(blockedReasons(facts({ view: view(server) }))), ['SNAPSHOT_CHANGED']);
    const running = blockedReasons(
      facts({ runningPreview: { id: 'j1' }, runningPublish: { id: 'j2', delivery: { state: 'pending' } } }),
    );
    assert.deepEqual(codes(running), ['PREVIEW_RUNNING', 'PUBLISH_RUNNING']);
    assert.equal(running[0].evidence.job, 'j1');
    assert.match(running[1].message, /cache update is still running/);
    const publishing = blockedReasons(facts({ runningPublish: { id: 'j3', delivery: null } }));
    assert.equal(publishing[0].message, 'A publication is in progress.');
  });

  test('an empty selection says whether a new preview cleared it', () => {
    assert.deepEqual(codes(blockedReasons(facts({ selected: [] }))), ['NOTHING_SELECTED']);
    assert.deepEqual(codes(blockedReasons(facts({ selected: [], cleared: true }))), ['SELECTION_CLEARED']);
    assert.deepEqual(
      codes(blockedReasons(facts({ selected: [], view: view([], null) }))),
      [],
      'no preview: nothing to select yet',
    );
  });

  test('a selected page of a failed source blocks until its accepted version is chosen', () => {
    const docs = { id: 'docs', displayName: 'Docs' };
    const blog = { id: 'blog', displayName: 'Blog' };
    const selectedPages = [{ pageId: 'a', source: 'docs' }];
    assert.deepEqual(staleSelectedSources([docs, blog], selectedPages, []), [docs]);
    assert.deepEqual(staleSelectedSources([docs, blog], selectedPages, ['docs']), []);
    const reasons = blockedReasons(facts({ staleSelected: [docs] }));
    assert.deepEqual(codes(reasons), ['STALE_SOURCE']);
    assert.equal(reasons[0].evidence.source, 'docs');
    assert.match(reasons[0].action, /Publish Docs pages from the previously accepted version/);
  });
});
