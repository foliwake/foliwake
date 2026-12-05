// The release view's Pages facts that need no store (dashboard issue #28): shared parts of the site
// chrome (header and footer pages: marked, counted, their review links on a page that shows them), the
// chrome read from a code release's shell, a preview job's pages compared with the previous preview (or
// live), and the reasons a publication is refused, moved out of release.ts unchanged.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { comparePages, previewResultChanges } from '../../dist/admin/preview-result.js';
import { blockedReasons } from '../../dist/admin/release-blocked.js';
import { readChrome, reviewPaths, sharedParts } from '../../dist/admin/release-chrome.js';

/** One channel as release.ts reads it: page ID → path and entry. */
function side(pages) {
  const entries = new Map();
  for (const [pageId, path, fields = {}, body = `<p>${pageId}</p>`] of pages) {
    entries.set(pageId, {
      path,
      entry: { page_id: pageId, body, metadata: { title: pageId, fields }, media: [], source_digest: null },
    });
  }
  return entries;
}

const CHROME = { header: '/nav', footer: '/footer' };

describe('shared parts (site chrome)', () => {
  const preview = side([
    ['home', '/'],
    ['blocks', '/blocks'],
    ['articles', '/articles'],
    ['nav', '/nav', { fragment: 'header' }],
    ['footer', '/footer', { fragment: 'footer' }],
  ]);
  const live = side([
    ['home', '/'],
    ['blocks', '/blocks'],
    ['nav', '/nav', { fragment: 'header' }],
  ]);

  test('the header and footer pages are shared parts; publishing one changes every live page that shows it', () => {
    const parts = sharedParts(CHROME, preview, live);
    assert.deepEqual([...parts.keys()].sort(), ['footer', 'nav']);
    assert.deepEqual(parts.get('nav'), { slot: 'header', pages: 2, shownOn: '/' });
    assert.deepEqual(parts.get('footer'), { slot: 'footer', pages: 2, shownOn: '/' });
  });

  test('nothing live yet: counted in the preview; no chrome: no shared parts', () => {
    assert.equal(sharedParts(CHROME, preview, null).get('nav').pages, 3);
    assert.equal(sharedParts(null, preview, live).size, 0);
  });

  test('a page override is a shared part too, shown on the pages that name it', () => {
    const special = side([
      ['home', '/'],
      ['landing', '/landing', { header: '/landing-nav' }],
      ['nav', '/nav'],
      ['landing-nav', '/landing-nav'],
    ]);
    const parts = sharedParts(CHROME, special, null);
    assert.deepEqual(parts.get('landing-nav'), { slot: 'header', pages: 1, shownOn: '/landing' });
    assert.deepEqual(parts.get('nav'), { slot: 'header', pages: 1, shownOn: '/' });
  });

  test('review links of a shared part open the page that shows it (its own address answers 404)', () => {
    const part = { slot: 'header', pages: 2, shownOn: '/' };
    const livePaths = new Set(['/', '/blocks', '/nav']);
    assert.deepEqual(reviewPaths(part, { preview: '/nav', live: '/nav' }, livePaths), { preview: '/', live: '/' });
    assert.deepEqual(
      reviewPaths(part, { preview: '/nav', live: null }, livePaths),
      { preview: '/', live: null },
      'not live yet',
    );
    assert.deepEqual(reviewPaths(null, { preview: '/blocks', live: '/blocks' }, livePaths), {
      preview: '/blocks',
      live: '/blocks',
    });
  });

  test('the chrome comes from the code release shell; a code release without one has none', async () => {
    const records = {
      'code-releases/cd_one.json': { shell: 'shell.json' },
      'code/cd_one/shell.json': { chrome: CHROME },
      'code-releases/cd_plain.json': { shell: 'shell.json' },
      'code/cd_plain/shell.json': { stylesheets: [] },
    };
    const store = {
      get: async (key) => {
        const value = records[key.replace(/^.*?(code-releases\/|code\/)/, '$1')];
        return value
          ? { status: 'ok', body: Buffer.from(JSON.stringify(value)), token: 't', contentType: 'application/json' }
          : { status: 'missing' };
      },
    };
    assert.deepEqual(await readChrome(store, 'cd_one'), CHROME);
    assert.equal(await readChrome(store, 'cd_plain'), null);
    assert.equal(await readChrome(store, 'cd_missing'), null);
    assert.equal(await readChrome(store, null), null);
  });
});

describe('a preview job compared with what the site showed before', () => {
  const before = side([
    ['a', '/a'],
    ['b', '/b'],
    ['gone', '/gone'],
  ]);
  const after = side([
    ['a', '/a'],
    ['b', '/b', {}, '<p>b, edited</p>'],
    ['new', '/new'],
  ]);

  test('pages added, changed and removed against the previous preview', () => {
    assert.deepEqual(comparePages(before, after, 'preview'), {
      changed: ['b'],
      added: ['new'],
      removed: ['gone'],
      against: 'preview',
    });
    assert.deepEqual(comparePages(null, after, 'nothing'), {
      changed: [],
      added: ['a', 'b', 'new'],
      removed: [],
      against: 'nothing',
    });
  });

  test('the job result keeps the syncs’ deferred files; without a comparison it is the syncs’ own count', () => {
    const synced = [
      {
        changed: [],
        added: [],
        removed: [],
        deferred: [{ pageId: 'b', file: 'b.md', message: 'saving' }],
        affected: ['a'],
      },
    ];
    const pageChanges = comparePages(before, after, 'preview');
    assert.deepEqual(previewResultChanges({ pageChanges }, synced), {
      ...pageChanges,
      deferred: synced[0].deferred,
      affected: ['a'],
    });
    assert.deepEqual(previewResultChanges({ pageChanges: null }, synced), synced[0]);
    assert.equal(previewResultChanges({ pageChanges: null }, []), null);
  });
});

describe('blocked reasons (moved out of release.ts)', () => {
  const base = {
    jobs: [],
    preview: { release: 'sr_p', code: 'cd_1' },
    live: { code: 'cd_1' },
    inputs: {},
    selections: {},
    codeCurrent: true,
    pendingCode: null,
  };
  const codes = (input) => blockedReasons({ ...base, ...input }).map((r) => r.code);

  test('the same reasons as before, in the same order', () => {
    assert.deepEqual(codes({}), []);
    assert.deepEqual(codes({ preview: null }), ['NO_PREVIEW']);
    const running = [
      { id: 'j1', kind: 'preview', state: 'running' },
      { id: 'j2', kind: 'publish', state: 'running', delivery: { state: 'pending' } },
    ];
    assert.deepEqual(codes({ jobs: running, preview: null }), ['PREVIEW_RUNNING', 'PUBLISH_RUNNING', 'NO_PREVIEW']);
    assert.match(blockedReasons({ ...base, jobs: running }).at(-1).message, /cache refresh is still running/);
    const snap = (id) => ({ snapshot: id, sequence: 1, revision: null, selected_at: '' });
    assert.deepEqual(codes({ inputs: { docs: snap('s1') }, selections: { docs: snap('s2') } }), ['SNAPSHOT_CHANGED']);
    assert.deepEqual(codes({ inputs: null, selections: { docs: snap('s2') } }), ['PREVIEW_UNVERIFIED']);
    assert.deepEqual(codes({ codeCurrent: false, live: { code: 'cd_2' } }), ['CODE_CHANGED']);
    assert.deepEqual(codes({ codeCurrent: false, live: { code: 'cd_2' }, pendingCode: 'cd_1' }), []);
  });
});
