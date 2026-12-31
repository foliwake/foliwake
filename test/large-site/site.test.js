// The generator of large sites (tools/large-site): the same options give the same site, a release it puts into a
// store is what the publisher makes of the same files, and the counter counts what it says.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { entryOf } from '../../tools/large-site/releases.mjs';
import { largeSite, markdownOf, pictureBytes } from '../../tools/large-site/site.mjs';
import { openStage } from '../../tools/large-site/stage.mjs';
import { workCounter } from '../../tools/large-site/work.mjs';
import { cleanupAll, live } from '../publish/helpers.js';

after(cleanupAll);

const filesOf = (site) =>
  site.pages.map((page) => [page.file, markdownOf(page), ...page.pictures.map((name) => pictureBytes(site, name))]);

test('the same options give the same site, and a larger one holds the smaller', () => {
  const site = largeSite({ pages: 40 });
  assert.deepEqual(filesOf(largeSite({ pages: 40 })), filesOf(site));
  assert.deepEqual(largeSite({ pages: 70 }).pages.slice(0, 40), site.pages);
  assert.notDeepEqual(filesOf(largeSite({ pages: 40, seed: 'another' })), filesOf(site));
});

test('every page has its own ID and address, a language, fields and pictures', () => {
  const site = largeSite({ pages: 200 });
  const { pages } = site;
  assert.equal(new Set(pages.map(({ id }) => id)).size, 200);
  assert.equal(new Set(pages.map(({ path }) => path)).size, 200);
  assert.deepEqual([...new Set(pages.map(({ lang }) => lang))], site.languages);
  for (const { fields, pictures } of pages) {
    assert.deepEqual(Object.keys(fields), ['level', 'number', 'topics']);
    assert.equal(pictures.length, 2);
  }
});

test('a generated entry is the one the publisher makes, but for the text and the encoded pictures', async () => {
  const stage = await openStage({ pages: 12 });
  const page = stage.site.pages[4];
  const { entry: generated } = entryOf(stage.site, page);
  assert.deepEqual((await live(stage.store)).cr.entries[page.path], generated);
  await stage.edit(page, 2);
  await stage.publish([page.id]);
  const { cr } = await live(stage.store);
  const published = cr.entries[page.path];
  assert.equal(Object.keys(cr.entries).length, 12);
  const { body, media, source_digest } = published;
  assert.notEqual(body, generated.body);
  assert.equal(media.length, generated.media.length);
  assert.deepEqual(published, { ...generated, body, media, source_digest }, 'nothing else differs');
});

test('the counter counts lists, JSON and the store while it measures, and puts the built-ins back', async () => {
  const { map } = Array.prototype;
  const objects = {
    putCreateOnly: async () => ({ status: 'created' }),
    get: async () => ({ status: 'ok', body: Buffer.from('[1,2,3]') }),
  };
  const { store, measure } = workCounter(objects);
  const { result, work } = await measure(async () => {
    await store.putCreateOnly('a', Buffer.from('[1,2,3]'), 'application/json');
    const { body } = await store.get('a');
    return JSON.parse(body.toString()).map((n) => n + 1);
  });
  assert.deepEqual(result, [2, 3, 4]);
  assert.deepEqual([work.visited, work.parsed, work.serialized, work.rows], [3, 7, 0, 0]);
  assert.deepEqual([work.requests, work.bytesUp, work.bytesDown], [2, 7, 7]);
  assert.equal(Array.prototype.map, map);
  const uncounted = await measure(() => [1, 2].map(String), { counting: false });
  assert.equal(uncounted.work.visited, 0);
});
