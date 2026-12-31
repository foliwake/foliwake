// What a person is told of the sitemap: by a publication and a preview, in the status, and by a rollback that goes on
// without one.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { SITE_FILE } from '@foliwake/release-formats/site-config';
import { sitemapManifestKey } from '@foliwake/release-formats/sitemap-files';
import { operationResult, operationResultSchema } from '../../dist/core/operation-result.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, live, open } from './helpers.js';
import { ASKS, losingStore, sitemapSite } from './sitemap-site.js';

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

test('the status says when the files are for an address the site has no more', async (t) => {
  const { ws, store, release } = await sitemapSite(t);
  committed(await release());
  const moved = await open(ws, store, { liveUrl: 'https://new.example.com' });
  t.after(() => moved.close());
  assert.equal((await moved.status()).live.sitemap.none, 'address-changed');
});

test('a rollback that goes on without its sitemap says so', async (t) => {
  const { store, gone } = losingStore(createMemoryStore());
  const site = await sitemapSite(t, { store });
  const { codeRelease } = committed(await site.release());
  committed(await site.publisher.rollbackCode({ to: site.plain, requestedBy: 'test' }));
  const lose = ({ sitemap_manifest: manifest }) => void (manifest && gone.add(sitemapManifestKey(manifest)));
  const losing = await open(site.ws, store, { liveUrl: LIVE_URL, hooks: { afterPrepared: lose } });
  t.after(() => losing.close());
  const done = told(committed(await losing.rollbackCode({ to: codeRelease, requestedBy: 'test' })));
  assert.deepEqual([done.sitemap.none, done.sitemap.urls, done.sitemap.target], ['off', 0, '/sitemap.xml']);
  assert.match(done.sitemap.why, /lost the list of parts/);
  assert.match(done.message, /This release has no sitemap\. .* The next publication tries again\./);
  assert.equal((await losing.status()).live.sitemap.none, 'off');
});
