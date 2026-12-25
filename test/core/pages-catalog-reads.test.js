// What the Pages answers cost at the store: two reads a request on a kept view, and the root of the media catalog as a
// third only while the preview shows one of its pictures (src/core/pages/view.ts).
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { EPOCH_KEY } from '../../dist/catalog/index.js';
import { openStore } from '../../dist/store/index.js';
import { page } from '../catalog/asset-site.js';
import { finished, ok } from './storage-move-site.js';
import { mediaSites, newRequest, png } from './media-site.js';

const T = { timeout: 120_000 };
let t;
let reads;
let restore;
before(async () => {
  t = await mediaSites({ ids: ['a'] });
  const store = openStore((await t.runtime.siteSettings('a')).store);
  const get = store.get;
  reads = [];
  store.get = (key, ...rest) => {
    reads.push(key);
    return get.call(store, key, ...rest);
  };
  restore = () => (store.get = get);
  const file = await t.upload('a', await png(20, 20, { r: 5, g: 5, b: 5 }));
  await t.author.media.create({ site: 'a', request: newRequest(), path: 'maps/town', file, alt: 'A town.' });
});
after(async () => {
  restore?.();
  await t?.close();
});

async function preview() {
  const now = (await t.operator.sites.status({ site: 'a' })).preview?.site_release ?? null;
  const input = { site: 'a', pages: null, expect: { preview: now } };
  ok(await finished(t.operator, await t.operator.channels.preview(input)), 'preview');
}
async function costOfList() {
  await t.operator.pages.list({ site: 'a' }); // builds the view
  reads.length = 0;
  await t.operator.pages.list({ site: 'a' });
  return [...reads].sort();
}
const REFS = ['refs/live.json', 'refs/preview.json'];

test('a preview without catalog pictures: the refs only, although the site has a catalog', T, async () => {
  await preview();
  reads.length = 0;
  await t.operator.pages.list({ site: 'a' });
  assert.ok(!reads.includes(EPOCH_KEY), 'nor when the view is built');
  assert.deepEqual(await costOfList(), REFS);
});

test('a preview with one: the root of the catalog too', T, async () => {
  const content = path.join(t.project.root, 'a-content');
  await writeFile(path.join(content, 'town.md'), page('town', '![](asset:maps/town)'));
  await preview();
  assert.deepEqual(await costOfList(), [EPOCH_KEY, ...REFS]);
});
