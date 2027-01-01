// What «Undo» on Pages goes back to (src/admin/release-undo.ts): the version before the last publication, when that
// version has pages. Going back to an empty one would take the site offline.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { madeByOf, undoOf } from '../../dist/admin/release-undo.js';
import { contentReleaseKey, siteReleaseKey } from '../../dist/publish/records.js';
import { createMemoryStore } from '../../dist/store/index.js';

const BEFORE = `sr_${'1'.repeat(32)}`;
const CONTENT = `cr_${'2'.repeat(32)}`;
const CODE = `cd_${'3'.repeat(64)}`;

/** A store with the version before, which has these pages; `reads` counts what is read of it. */
async function storeWith(pages) {
  const memory = createMemoryStore();
  const entries = Object.fromEntries(pages.map((id) => [`/${id}`, { page_id: id }]));
  const put = (key, value) => memory.putCreateOnly(key, Buffer.from(JSON.stringify(value)));
  await put(siteReleaseKey(BEFORE), { content_release: CONTENT, code_release: CODE });
  await put(contentReleaseKey(CONTENT), { entries });
  const store = { ...memory, reads: 0 };
  store.get = async (...args) => {
    store.reads += 1;
    return memory.get(...args);
  };
  return store;
}

const live = (pages, published, kind = 'content_publish') => ({
  generation: 4,
  entries: new Map(pages.map((id) => [id, {}])),
  madeBy: madeByOf({ parent: BEFORE, operation: { kind, pages: published } }),
});
const ordinary = () => false;

test('the first publication: nothing to go back to', async () => {
  const store = await storeWith([]);
  assert.equal(await undoOf(store, live(['home', 'soup'], ['home', 'soup']), ordinary), null);
});

test('a later one that took in every page: the version before is read, and has pages', async () => {
  const store = await storeWith(['home']);
  assert.deepEqual(await undoOf(store, live(['home'], ['home']), ordinary), { generation: 3 });
});

test('other pages of live were there before: nothing is read', async () => {
  const store = await storeWith([]);
  assert.deepEqual(await undoOf(store, live(['home', 'soup'], ['soup']), ordinary), { generation: 3 });
  assert.equal(store.reads, 0);
});

test('a header that was live alone is no page to go back to', async () => {
  const store = await storeWith([]);
  const isShared = (id) => id === 'header';
  assert.equal(await undoOf(store, live(['header', 'home'], ['home']), isShared), null);
  assert.ok(store.reads > 0, 'the version before was asked');
});

test('live was made by a rollback, a release of code or nothing known: not undone on Pages', async () => {
  const store = await storeWith(['home']);
  for (const kind of ['rollback_full', 'site_migration', 'unpublish', 'init', undefined]) {
    assert.equal(await undoOf(store, live(['home', 'soup'], ['soup'], kind ?? null), ordinary), null, String(kind));
  }
});

test('the version before cannot be read: no undo is offered', async () => {
  const store = createMemoryStore();
  assert.equal(await undoOf(store, live(['home'], ['home']), ordinary), null);
});
