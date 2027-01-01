// The workspace's hash routes (admin-ui/src/routes.ts) and the remembered site (shell/site-memory.ts):
// retired addresses open their new place, and the shell names a site wherever one exists.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { importSource } from './ts-source.js';

const { ACTIVITY_TAB, SECTIONS, parseRoute, siteHash } = await importSource('routes.ts');
const { fallbackSite } = await importSource('shell/site-memory.ts');

describe('routes', () => {
  test('the rail has the seven site screens, in order', () => {
    const names = ['Pages', 'Redirects', 'Media', 'Sources', 'Code', 'History', 'Settings'];
    assert.deepEqual(Object.values(SECTIONS), names);
  });

  test('Redirects takes no sub-path', () => {
    const route = { kind: 'site', siteId: 'learn', section: 'redirects', sub: null };
    assert.deepEqual(parseRoute('#/sites/learn/redirects'), { route, canonical: null });
    assert.deepEqual(parseRoute('#/sites/learn/redirects/rows'), { route, canonical: '#/sites/learn/redirects' });
  });

  test('a canonical hash parses to its route without a replacement', () => {
    assert.deepEqual(parseRoute('#/sites/learn/pages/p1'), {
      route: { kind: 'site', siteId: 'learn', section: 'pages', sub: 'p1' },
      canonical: null,
    });
    assert.deepEqual(parseRoute('#/sites/learn/code').canonical, null);
    assert.deepEqual(parseRoute('#/sites/learn/history/activity').route, {
      kind: 'site',
      siteId: 'learn',
      section: 'history',
      sub: ACTIVITY_TAB,
    });
  });

  test('Overview is retired: its address and a bare site open Pages', () => {
    for (const hash of ['#/sites/learn/overview', '#/sites/learn', '#/sites/learn/nowhere']) {
      const { route, canonical } = parseRoute(hash);
      assert.deepEqual(route, { kind: 'site', siteId: 'learn', section: 'pages', sub: null }, hash);
      assert.equal(canonical, '#/sites/learn/pages', hash);
    }
  });

  test('Frontend is now Code, and its old address still works', () => {
    const { route, canonical } = parseRoute('#/sites/learn/frontend');
    assert.deepEqual(route, { kind: 'site', siteId: 'learn', section: 'code', sub: null });
    assert.equal(canonical, '#/sites/learn/code');
    assert.equal(parseRoute('#/sites/learn/code/extra').canonical, '#/sites/learn/code');
  });

  test('Activity is a tab of History, and its old address still works', () => {
    const { route, canonical } = parseRoute('#/sites/learn/activity');
    assert.deepEqual(route, { kind: 'site', siteId: 'learn', section: 'history', sub: ACTIVITY_TAB });
    assert.equal(canonical, siteHash('learn', 'history', ACTIVITY_TAB));
    assert.equal(canonical, '#/sites/learn/history/activity');
  });

  test('a History release and a Settings tab are kept; an unknown Settings tab is dropped', () => {
    assert.equal(parseRoute('#/sites/learn/history/sr_01').route.sub, 'sr_01');
    assert.equal(parseRoute('#/sites/learn/settings/storage').route.sub, 'storage');
    assert.equal(parseRoute('#/sites/learn/settings/nope').canonical, '#/sites/learn/settings');
  });

  test('the image settings moved to Images, and their old address still works', () => {
    const { route, canonical } = parseRoute('#/sites/learn/settings/media');
    assert.deepEqual(route, { kind: 'site', siteId: 'learn', section: 'settings', sub: 'images' });
    assert.equal(canonical, '#/sites/learn/settings/images');
  });

  test('a picture opens over Media', () => {
    const { route, canonical } = parseRoute('#/sites/learn/media/as_1');
    assert.deepEqual([route.section, route.sub, canonical], ['media', 'as_1', null]);
  });
});

describe('the remembered site', () => {
  test('is named while it exists, else the first site; null only without sites', () => {
    assert.equal(fallbackSite(['a', 'b'], 'b'), 'b');
    assert.equal(fallbackSite(['a', 'b'], 'gone'), 'a');
    assert.equal(fallbackSite(['a', 'b'], null), 'a');
    assert.equal(fallbackSite([], 'b'), null);
  });
});
