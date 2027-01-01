// The words of the dashboard's changes to live (admin-ui/src/screens/live-change/texts.ts): one noun
// ("version"), the Undo label, what a rollback changes, which role may, and why a change was refused.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { importSource } from './ts-source.js';

const texts = await importSource('screens/live-change/texts.ts');
const { changesNothing, codeChangeText, liveHostOf, pageChangeText, refusalText, roleReason, undoLabel, versionName } =
  texts;
const { noPagesText, takesOffline } = texts;

const plan = (pages, changes = false) => ({
  live: 'sr_a',
  to: 'sr_b',
  code: { changes, live: 'cd_a', to: 'cd_b' },
  pages,
});

test('one noun: a site release is a "version"', () => {
  assert.equal(versionName(4), 'version 4');
  assert.equal(versionName(null), 'the earlier version');
  assert.equal(undoLabel(5), 'Undo (make version 4 live)');
  assert.equal(undoLabel(1), 'Undo (make the previous version live)');
  assert.equal(undoLabel(null), 'Undo (make the previous version live)');
});

test('a rollback to a version without pages: the site goes offline, or stays offline', () => {
  const gone = { change: 'removed', shared: null };
  const to = (pagesAfter, pages) => ({ pagesAfter, pages });
  assert.equal(takesOffline(to(0, [gone])), true);
  assert.match(noPagesText(to(0, [gone])), /^That version has no page: visitors find none/);
  for (const pages of [[], [{ ...gone, shared: 'header' }]]) {
    assert.equal(takesOffline(to(0, pages)), false, 'no page is live now either');
    assert.match(noPagesText(to(0, pages)), /stays offline/);
  }
  assert.deepEqual([takesOffline(to(1, [gone])), noPagesText(to(1, [gone]))], [false, null]);
});

test('what a rollback changes, page by page and in the code', () => {
  assert.equal(pageChangeText({ change: 'returns', livePath: null }), 'comes back to live');
  assert.equal(pageChangeText({ change: 'removed', livePath: '/help' }), 'is taken off live');
  assert.equal(pageChangeText({ change: 'moved', livePath: '/team' }), 'goes back to its earlier address (now /team)');
  assert.match(codeChangeText({ changes: true }), /code goes back too/);
  assert.match(codeChangeText({ changes: false }), /stays as it is/);
  assert.equal(changesNothing(plan([])), true);
  assert.equal(changesNothing(plan([], true)), false, 'code alone is a change');
});

test('a role that may not is told why; an unknown answer leaves the server to decide', () => {
  const access = (actions) => ({ site: 's', installation: false, role: 'author', live: false, actions });
  assert.match(
    roleReason(access({ 'release.rollback': false }), 'release.rollback'),
    /may not make an earlier version live/,
  );
  assert.equal(roleReason(access({ 'publish.live': true }), 'publish.live'), null);
  assert.equal(roleReason(null, 'release.rollback'), null);
});

test('refusals in words; the server message otherwise', () => {
  assert.match(refusalText('PUBLISH_SUPERSEDED', 'x'), /^Live changed since you looked/);
  assert.equal(refusalText('OTHER', 'Server says no.'), 'Server says no.');
  assert.match(refusalText(null, null), /live is unchanged/);
});

test('the live host: of the live address, else the configured one', () => {
  assert.equal(
    liveHostOf({ addresses: null, raw: { liveHosts: ['a.example'] } }, 'http://x.live.localhost:18620'),
    'x.live.localhost:18620',
  );
  assert.equal(liveHostOf({ addresses: null, raw: { liveHosts: ['a.example'] } }), 'a.example');
});

test('every page changes when a shared part or the code changes, with the pages live after it', () => {
  const { everyPageText, shortCode, PAGE_MARK } = texts;
  const page = (change, shared = null) => ({
    id: change,
    path: `/${change}`,
    title: null,
    change,
    livePath: null,
    shared,
  });
  const code = (changes) => ({ changes, live: 'cd_a91f3c2ffff', to: 'cd_7e21b04eeee' });
  assert.equal(
    everyPageText({ pages: [page('changed', 'header'), page('removed')], code: code(true), pagesAfter: 8 }),
    'Every page changes (8): the header and the code differ from live.',
  );
  assert.equal(
    everyPageText({ pages: [page('removed', 'footer')], code: code(false), pagesAfter: 3 }),
    'Every page changes (3): the footer differs from live.',
  );
  assert.equal(
    everyPageText({ pages: [], code: code(true) }),
    'Every page changes: the code differs from live.',
    'an older server without the count',
  );
  assert.equal(
    everyPageText({ pages: [page('changed')], code: code(false), pagesAfter: 4 }),
    null,
    'only listed pages',
  );
  assert.equal(shortCode('cd_a91f3c2ffff'), 'a91f3c2');
  assert.deepEqual(PAGE_MARK, { changed: 'Changed', returns: 'Back', removed: 'Off', moved: 'Moved' });
});
