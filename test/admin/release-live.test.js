// What the release view tells of live (src/admin/release-live.ts): whether it has any page of its own, which one is the
// last, and whether the last publication can be undone. What cannot be read is «not known», never «none».
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { livePageFacts } from '../../dist/admin/release-live.js';
import { contentReleaseKey, siteReleaseKey } from '../../dist/publish/records.js';
import { createMemoryStore } from '../../dist/store/index.js';

const id = (prefix, digit, length = 32) => `${prefix}_${digit.repeat(length)}`;
const WITH_NAV = id('cd', 'a', 64);
const PLAIN = id('cd', 'b', 64);
const DAMAGED = id('cd', 'c', 64);
const BEFORE = id('sr', '1');

const entryOf = (page, header) => ({ page_id: page, metadata: header ? { fields: { header } } : {} });

let places = 0;
/**
 * The facts of live with these pages (a page, or a page and the header it names), made by an operation over the version
 * `before`. Each call is another storage. `reads`: how often the page list of the version before was read.
 */
async function facts({ live = ['home'], before = ['home'], code = WITH_NAV, made = {}, redirects = {} }) {
  const store = createMemoryStore();
  const put = (key, value) => store.putCreateOnly(key, Buffer.from(JSON.stringify(value)));
  const content = id('cr', '1');
  await put(siteReleaseKey(BEFORE), { content_release: content, code_release: code });
  const entries = Object.fromEntries(before.map((page) => [`/${page}`, entryOf(page)]));
  await put(contentReleaseKey(content), { html_contract: 1, entries });
  for (const [known, chrome] of [
    [WITH_NAV, { header: '/nav' }],
    [PLAIN, null],
  ]) {
    await put(`code-releases/${known}.json`, { shell: 'shell.json' });
    await put(`code/${known}/shell.json`, { chrome });
  }
  let reads = 0;
  const get = (key, ...rest) => {
    if (key === contentReleaseKey(content)) reads += 1;
    return store.get(key, ...rest);
  };
  const names = live.map((one) => [one].flat());
  const pages = names.map(([page]) => page);
  const record = { parent: BEFORE, operation: { kind: 'content_publish', pages, ...made }, ...redirects };
  const list = names.map(([page, header]) => [page, { path: `/${page}`, entry: entryOf(page, header) }]);
  places += 1;
  const at = { storageTarget: `bucket-${places}` };
  return { ...(await livePageFacts(at, { get }, { code, entries: new Map(list), record })), reads };
}

test('the header that the code of live names is no page of its own, and the last page is named', async () => {
  const pages = async (live, code) => {
    const { isEmpty, lastPage } = await facts({ live, code });
    return [isEmpty, lastPage];
  };
  assert.deepEqual(await pages([]), [true, null]);
  assert.deepEqual(await pages(['nav']), [true, null]);
  assert.deepEqual(await pages(['nav', 'home']), [false, '/home']);
  assert.deepEqual(await pages(['nav', 'home', 'soup']), [false, null]);
  assert.deepEqual(await pages(['nav'], PLAIN), [false, '/nav'], 'an ordinary page for other code');
  assert.deepEqual(await pages(['own-header', ['home', '/own-header']]), [false, null], 'then that header is a page');
});

test('code of live that cannot be read: nothing is claimed', async () => {
  for (const code of [DAMAGED, null]) {
    assert.deepEqual(await facts({ code }), { isEmpty: null, lastPage: null, undoable: false, reads: 0 });
  }
});

test('a publication can be undone when the version before it has pages', async () => {
  assert.equal((await facts({})).undoable, true);
  assert.equal((await facts({ before: [] })).undoable, false, 'the first publication');
  assert.equal((await facts({ before: ['nav'] })).undoable, false, 'a header alone');
  const one = await facts({ live: ['home', 'soup'], made: { pages: ['soup'] } });
  assert.deepEqual([one.undoable, one.reads], [true, 0], 'another page was there before: nothing more is read');
});

test('only a publication of pages is undone here, and only one with the same redirects', async () => {
  for (const kind of ['rollback_full', 'site_migration', 'unpublish', 'init']) {
    assert.equal((await facts({ made: { kind } })).undoable, false, kind);
  }
  assert.equal((await facts({ redirects: { redirects: { digest: 'sha256-other' } } })).undoable, false);
});
