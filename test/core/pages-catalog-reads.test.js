// What the Pages answers cost at the store, seen by a proxy before it: two reads a request on a kept view; only while
// the preview shows pictures of the media catalog also its root, and one question for each page with one
// (src/core/pages/view.ts). And a uses record that is lost, or there again, is told at the next request.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { EPOCH_KEY } from '../../dist/catalog/index.js';
import { UNTOLD, bothUpdates, mediaUpdates, seeMedia } from '../../dist/core/pages/data-updated.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { SKIP_STORE } from '../acceptance/helpers.js';
import { page } from '../catalog/asset-site.js';
import { finished, ok } from './storage-move-site.js';
import { mediaSites, newRequest, png } from './media-site.js';

const T = { timeout: 120_000, skip: SKIP_STORE };
let t;
before(async () => {
  if (SKIP_STORE) return;
  t = await mediaSites({ ids: ['a'], faulty: true });
  const file = await t.upload('a', await png(20, 20, { r: 5, g: 5, b: 5 }));
  await t.author.media.create({ site: 'a', request: newRequest(), path: 'maps/town', file, alt: 'A town.' });
});
after(() => t?.close());

async function preview() {
  const now = (await t.operator.sites.status({ site: 'a' })).preview?.site_release ?? null;
  const input = { site: 'a', pages: null, expect: { preview: now } };
  ok(await finished(t.operator, await t.operator.channels.preview(input)), 'preview');
}
/** The objects one list reads. */
async function readsOfList() {
  const from = t.proxy.asked.length;
  await t.operator.pages.list({ site: 'a' });
  return t.proxy.asked.slice(from).sort();
}
const marked = async () =>
  (await t.operator.pages.list({ site: 'a', filter: 'dataUpdated' })).pages.map(({ id }) => id);
const REFS = ['GET refs/live.json', 'GET refs/preview.json'];

test('a preview without catalog pictures: the refs only, although the site has a catalog', T, async () => {
  await preview();
  assert.ok(!(await readsOfList()).includes(`GET ${EPOCH_KEY}`), 'nor when the view is built');
  assert.deepEqual(await readsOfList(), REFS);
});

test('a preview with one: the root of the catalog too, and whether the uses record is there', T, async () => {
  await writeFile(path.join(t.project.root, 'a-content', 'town.md'), page('town', '![](asset:maps/town)'));
  await preview();
  await readsOfList();
  const [root, live, now, record, ...more] = await readsOfList();
  assert.deepEqual([root, live, now, more], [`GET ${EPOCH_KEY}`, ...REFS, []]);
  assert.match(record, /^HEAD bindings\/v1\/assets\/uses\/[0-9a-f]{64}\.json$/);
});

test('a page whose uses record is lost is marked at once, and no longer once it is there again', T, async () => {
  assert.deepEqual(await marked(), [], 'an answer that is kept');
  const record = /^bindings\/v1\/assets\/uses\//;
  t.proxy.rule('HEAD', record, { times: 2, status: 404 });
  t.proxy.rule('GET', record, { times: 2, status: 404 });
  assert.deepEqual(await marked(), ['town']);
  assert.deepEqual(await marked(), ['town']);
  t.proxy.clear();
  assert.deepEqual(await marked(), []);
});

test('a record that is back when it is read: the answer is of the moment it was asked for', T, async () => {
  const record = /^bindings\/v1\/assets\/uses\//;
  for (const _ of [1, 2]) {
    t.proxy.rule('HEAD', record, { times: 1, status: 404 });
    assert.deepEqual(await marked(), ['town']);
    assert.deepEqual(await marked(), []);
  }
});

test('an answer told while the catalog changed is not kept', async () => {
  const entries = new Map([['p', { bound: { assets: { versions: {}, uses: `sha256:${'0'.repeat(64)}` } } }]]);
  const preview = { entries };
  const store = createMemoryStore();
  await store.putCreateOnly(EPOCH_KEY, Buffer.from('one'));
  const seen = { ...(await seeMedia(store, preview)), missing: ['p'] };
  const catalog = { read: async () => ({ state: { items: {} } }) };
  const keeps = async () => (await mediaUpdates({ catalog, store }, preview, seen)).keep;
  assert.equal(await keeps(), true);
  const { token } = await store.get(EPOCH_KEY);
  await store.putIfMatch(EPOCH_KEY, Buffer.from('two'), token);
  assert.equal(await keeps(), false);
});

test('nothing is marked while a part of the answer is unknown', () => {
  const told = { known: true, keep: true, pages: new Set(['p']) };
  for (const both of [bothUpdates(told, UNTOLD), bothUpdates(UNTOLD, told)]) {
    assert.deepEqual(both, { known: false, keep: false, pages: new Set() });
  }
});

test('a root of the catalog that cannot be read leaves the list, with marks unknown', T, async () => {
  t.proxy.rule('GET', new RegExp(`^${EPOCH_KEY}$`), { times: 20, status: 403 });
  const { pages, dataKnown } = await t.operator.pages.list({ site: 'a' });
  t.proxy.clear();
  assert.equal(dataKnown, false);
  assert.ok(pages.some(({ id }) => id === 'town'));
  assert.equal((await t.operator.pages.list({ site: 'a' })).dataKnown, true);
});
