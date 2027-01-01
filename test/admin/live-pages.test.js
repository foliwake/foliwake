// How many pages of their own a version has (src/operations/live-pages.ts), and what the dashboard makes of it: the
// pages of live, what «Undo» goes back to, and whether a return to an earlier version empties the site. A version is
// counted with the header and footer of its own code; what cannot be read is «not known», never «none».
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { madeByOf, undoOf } from '../../dist/admin/release-live.js';
import { listedIn } from '../../dist/core/pages/folders.js';
import { livePagesOf } from '../../dist/operations/live-pages.js';
import { comparePages } from '../../dist/operations/rollback-changes.js';
import { contentReleaseKey, siteReleaseKey } from '../../dist/publish/records.js';
import { createMemoryStore } from '../../dist/store/index.js';

const id = (prefix, digit, length = 32) => `${prefix}_${digit.repeat(length)}`;
const WITH_NAV = id('cd', 'a', 64);
const PLAIN = id('cd', 'b', 64);
const DAMAGED = id('cd', 'c', 64);

/** A store with one version: these pages, rendered with `code`. */
async function versionOf(pages, code) {
  const store = createMemoryStore();
  const put = (key, value) => store.putCreateOnly(key, Buffer.from(JSON.stringify(value)));
  const release = { content_release: id('cr', '2'), code_release: code };
  await put(siteReleaseKey(id('sr', '1')), release);
  const entries = pages.map((page) => [`/${page}`, { page_id: page, body: page, metadata: {}, media: [] }]);
  await put(contentReleaseKey(release.content_release), { html_contract: 1, entries: Object.fromEntries(entries) });
  for (const [known, chrome] of [
    [WITH_NAV, { header: '/nav' }],
    [PLAIN, null],
  ]) {
    await put(`code-releases/${known}.json`, { shell: 'shell.json' });
    await put(`code/${known}/shell.json`, { chrome });
  }
  return { store, release };
}

let places = 0;
/** What is counted is kept by the storage and the release: each call is another storage. */
const counted = async (pages, code) => {
  const { store } = await versionOf(pages, code);
  return livePagesOf(`bucket-${(places += 1)}`, store, id('sr', '1'));
};

test('the header that the version’s own code names is no page; the last page is named', async () => {
  assert.deepEqual(await counted(['nav'], WITH_NAV), { count: 0, last: null });
  assert.deepEqual(await counted(['nav'], PLAIN), { count: 1, last: 'nav' }, 'an ordinary page for other code');
  assert.deepEqual(await counted(['nav', 'home'], WITH_NAV), { count: 1, last: 'home' });
  assert.deepEqual(await counted(['nav', 'home', 'soup'], WITH_NAV), { count: 2, last: null });
});

test('code or records that cannot be read: not known', async () => {
  assert.equal(await counted(['home'], DAMAGED), null);
  assert.equal(await livePagesOf('empty', createMemoryStore(), id('sr', '1')), null);
});

test('Undo goes back to the version before the last publication, when that is known to have pages', async () => {
  const undo = async (pages, code = WITH_NAV, kind = 'content_publish') => {
    const { store } = await versionOf(pages, code);
    const madeBy = madeByOf({ parent: id('sr', '1'), operation: { kind } });
    return undoOf({ storageTarget: `undo-${(places += 1)}` }, store, { generation: 4, madeBy });
  };
  assert.deepEqual(await undo(['home']), { generation: 3 });
  assert.equal(await undo(['nav']), null, 'a header alone is no page to go back to');
  assert.equal(await undo([]), null, 'before the first publication');
  assert.equal(await undo(['home'], DAMAGED), null);
  for (const kind of ['rollback_full', 'site_migration', 'unpublish', 'init', null]) {
    assert.equal(await undo(['home'], WITH_NAV, kind), null, String(kind));
  }
});

test('a rollback tells the pages on both sides, and null for a side whose code is damaged', async () => {
  const { store, release } = await versionOf(['nav', 'home'], WITH_NAV);
  const numbers = async (code) => {
    const plan = await comparePages(store, { current: release, target: { ...release, code_release: code } });
    return [plan.pagesNow, plan.pagesAfter];
  };
  assert.deepEqual(await numbers(PLAIN), [1, 2]);
  assert.deepEqual(await numbers(DAMAGED), [1, null]);
});

test('the release view lists a page in the folder of pages.tree, header and footer by their path too', () => {
  const folderOf = listedIn([{ path: '/' }, { path: '/parts/nav' }, { path: '/lessons' }, { path: '/lessons/a' }]);
  assert.deepEqual(['/', '/parts/nav', '/lessons', '/lessons/a'].map(folderOf), [
    '/',
    '/parts',
    '/lessons',
    '/lessons',
  ]);
});
