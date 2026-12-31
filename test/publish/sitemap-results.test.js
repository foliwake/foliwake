// What a person is told of the sitemap: by a publication and a preview, in the status, and by a rollback that goes on
// without one.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { SITE_FILE } from '@foliwake/release-formats/site-config';
import { operationResult, operationResultSchema } from '../../dist/core/operation-result.js';
import { StoreError } from '../../dist/store/errors.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, git, live, makeWorkspace, open, writeContent } from './helpers.js';
import { ASKS, sitemapSite, storeCode } from './sitemap-site.js';

after(cleanupAll);

const LIVE_URL = 'https://www.example.com';
const OPEN = 'version: 1\nallow: ["/**"]\n';
const asking = (access) => ({ [SITE_FILE]: ASKS, 'access.yaml': access });

const committed = (result) => {
  assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  return result;
};
const told = (result) => {
  const options = { scrub: (text) => text, live: true };
  return operationResultSchema.parse(JSON.parse(JSON.stringify(operationResult(result, options))));
};

test('a site that does not ask is told nothing', async (t) => {
  const { publisher, publish, write } = await sitemapSite(t);
  await write('c');
  const result = committed(await publish('c'));
  assert.equal(Object.hasOwn(told(result), 'sitemap'), false);
  assert.equal(Object.hasOwn(await publisher.preview({ requestedBy: 'test' }), 'sitemap'), false);
  assert.equal((await publisher.status()).live.sitemap, null);
});

test('a release says how many addresses its sitemap has, or why it has none, also in its message', async (t) => {
  const { publisher, publish, write, release } = await sitemapSite(t);
  const target = '/sitemap.xml';
  assert.deepEqual(told(await release()).sitemap, { target, urls: 2, none: null, why: null });
  assert.deepEqual((await publisher.status()).live.sitemap, { target, urls: 2, none: null });
  await write('c');
  assert.deepEqual(told(await publish('c')).sitemap, { target, urls: 3, none: null, why: null });

  const closed = told(await release(asking(`${OPEN}deny: ["/sitemap.xml"]\n`)));
  assert.deepEqual([closed.sitemap.none, closed.sitemap.urls], ['closed', 0]);
  assert.match(closed.message, /No sitemap: a deny of access\.yaml matches \/sitemap\.xml\./);
  assert.equal((await publisher.status()).live.sitemap.none, 'closed');
});

test('a preview says what would come and go, and changes nothing', async (t) => {
  const { store, publisher, write, release } = await sitemapSite(t);
  committed(await release());
  const before = (await live(store)).ref;
  await write('b', { more: 'robots: noindex\n' });
  await write('c');
  await write('d');
  const preview = await publisher.preview({ pages: ['b', 'c', 'd'], requestedBy: 'test' });
  assert.deepEqual(told(preview).sitemap, {
    target: '/sitemap.xml',
    urls: 3,
    none: null,
    why: null,
    changes: { added: 2, removed: 1 },
  });
  assert.deepEqual((await live(store)).ref, before);
});

test('a preview with new code is told by that code: a sitemap that comes, one that goes, another target', async (t) => {
  const { store, publisher, plain, release } = await sitemapSite(t);
  const previewed = async (files) => {
    const compilationCode = files === null ? plain : await storeCode(store, plain, files);
    const request = { pages: ['a', 'b'], compilationCode, requestedBy: 'test' };
    return told(await publisher.preview(request)).sitemap;
  };
  const comes = await previewed({ [SITE_FILE]: ASKS });
  assert.deepEqual([comes.target, comes.none, comes.changes], ['/sitemap.xml', null, { added: 2, removed: 0 }]);
  committed(await release());
  assert.equal(await previewed(null), undefined, 'the code that goes live asks for none');
  const moved = await previewed({ [SITE_FILE]: 'version: 1\nsitemap: { target: /map.xml }\n' });
  assert.equal(moved.target, '/map.xml');
  const closing = await previewed(asking(`${OPEN}deny: ["/b"]\n`));
  assert.deepEqual([closing.urls, closing.changes], [1, { added: 0, removed: 1 }]);
});

test('while new code waits, a preview counts against what is live now, not what the code met', async (t) => {
  const { store, publisher, write, publish, release } = await sitemapSite(t);
  const { codeRelease: liveCode } = committed(await release());
  const waiting = await storeCode(store, liveCode, asking(`${OPEN}deny: ["/d"]\n`));
  committed(await publisher.prepareMigration({ codeRelease: waiting, requestedBy: 'test' }));
  await write('c');
  await write('d');
  committed(await publisher.preview({ pages: ['c', 'd'], requestedBy: 'test' }));
  assert.equal(told(await publish('c', 'd')).sitemap.urls, 4, 'live lists a, b, c and d by its own code');
  await write('e');
  const preview = committed(await publisher.preview({ pages: ['e'], requestedBy: 'test' }));
  assert.match(preview.message, /still waiting in preview/);
  // With the waiting code live: e comes, and d, which came to live since and which that code closes, goes.
  const { urls, changes } = told(preview).sitemap;
  assert.deepEqual([urls, changes], [4, { added: 1, removed: 1 }]);
});

test('a preview says why there would be no sitemap beside what else there is to know', async (t) => {
  const { ws, publisher, release } = await sitemapSite(t);
  committed(await release(asking(`${OPEN}deny: ["/sitemap.xml"]\n`)));
  await writeContent(ws, 'broken.md', '---\nid: broken\npath: /broken\n---\n\n# No title in the front matter\n');
  const { message } = committed(await publisher.preview({ requestedBy: 'test' }));
  assert.match(message, /Pages with errors were left out of the preview: broken/);
  assert.match(message, /No sitemap: a deny of access\.yaml matches \/sitemap\.xml\./);
});

test('the first release of a site reports like any other', async (t) => {
  const first = async (files, options) => {
    const ws = await makeWorkspace();
    for (const [file, text] of Object.entries(files)) await writeFile(path.join(ws, file), text);
    git(ws, 'add', ...Object.keys(files));
    commitCode(ws, 'settings');
    const store = createMemoryStore();
    const publisher = await open(ws, store, options);
    t.after(() => publisher.close());
    const result = told(committed(await publisher.init({ requestedBy: 'test' })));
    return [result.sitemap?.none, (await publisher.status()).live.sitemap?.none, (await live(store)).sr.sitemap_files];
  };
  const liveUrl = LIVE_URL;
  const recorded = { origin: LIVE_URL, target: '/sitemap.xml', parts: 0, urls: 0 };
  assert.deepEqual(await first({ [SITE_FILE]: ASKS }, { liveUrl }), [
    'no-pages',
    'no-pages',
    { ...recorded, none: 'no-pages' },
  ]);
  const closed = asking(`${OPEN}deny: ["/sitemap.xml"]\n`);
  assert.deepEqual(await first(closed, { liveUrl }), ['closed', 'closed', { ...recorded, none: 'closed' }]);
  const nowhere = { ...recorded, origin: null, none: 'no-address' };
  assert.deepEqual(await first({ [SITE_FILE]: ASKS }, {}), ['no-address', 'no-address', nowhere]);
  assert.deepEqual(await first({ [SITE_FILE]: 'version: 1\n' }, { liveUrl }), [undefined, undefined, undefined]);
});

test('the status gives the reason of now: from what the release recorded and the address the site has', async (t) => {
  const { ws, store, publish, release } = await sitemapSite(t);
  const noneWith = async (liveUrl) => {
    const publisher = await open(ws, store, { liveUrl });
    const { sitemap } = (await publisher.status()).live;
    publisher.close();
    return [sitemap.none, sitemap.urls];
  };
  committed(await release());
  assert.deepEqual(await noneWith(LIVE_URL), [null, 2]);
  assert.deepEqual(await noneWith('https://new.example.com'), ['address-changed', 0]);
  assert.deepEqual(await noneWith(null), ['no-address', 0]);

  const without = await open(ws, store, { liveUrl: null });
  t.after(() => without.close());
  committed(await without.publish({ pages: ['a'], requestedBy: 'test' }));
  assert.deepEqual(await noneWith(null), ['no-address', 0]);
  assert.deepEqual(
    await noneWith(LIVE_URL),
    ['address-changed', 0],
    'it was set since: a publication is what it needs',
  );
  committed(await publish('a'));
  assert.deepEqual(await noneWith(LIVE_URL), [null, 2]);
});

test('a rollback that goes on without its sitemap says so', async (t) => {
  const memory = createMemoryStore();
  let isFull = false;
  const putCreateOnly = async (key, ...rest) => {
    if (isFull && key.startsWith('sitemap')) throw new StoreError('unavailable', 'no room');
    return memory.putCreateOnly(key, ...rest);
  };
  const site = await sitemapSite(t, { store: { ...memory, putCreateOnly } });
  const { codeRelease } = committed(await site.release());
  committed(await site.publisher.rollbackCode({ to: site.plain, requestedBy: 'test' }));
  isFull = true;
  const done = told(committed(await site.publisher.rollbackCode({ to: codeRelease, requestedBy: 'test' })));
  assert.deepEqual([done.sitemap.none, done.sitemap.urls, done.sitemap.target], ['off', 0, '/sitemap.xml']);
  assert.match(done.sitemap.why, /cannot be reached/);
  assert.match(done.message, /This release has no sitemap\. .* The next publication tries again\./);
  assert.equal((await site.publisher.status()).live.sitemap.none, 'off');
});
