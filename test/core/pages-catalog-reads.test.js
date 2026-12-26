// What the Pages answers cost at the store, seen by a proxy before it: two reads a request on a kept view, and the root of
// the media catalog as a third only while the preview shows one of its pictures (src/core/pages/view.ts). And an answer
// told without a page's uses record is not kept.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { EPOCH_KEY } from '../../dist/catalog/index.js';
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

test('a preview with one: the root of the catalog too', T, async () => {
  await writeFile(path.join(t.project.root, 'a-content', 'town.md'), page('town', '![](asset:maps/town)'));
  await preview();
  await readsOfList();
  assert.deepEqual(await readsOfList(), [`GET ${EPOCH_KEY}`, ...REFS]);
});

test('a page whose uses record is missing is marked, and no longer once it is there again', T, async () => {
  await preview(); // a view that was not told yet
  t.proxy.rule('GET', /^bindings\/v1\/assets\/uses\//, { times: 2, status: 404 });
  assert.deepEqual(await marked(), ['town']);
  assert.deepEqual(await marked(), ['town'], 'asked again, not kept');
  assert.deepEqual(await marked(), []);
});
