// What a person is told of the sitemap: by a publication and a preview, in the status, and before a rollback that would
// show more than live does.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { SITE_FILE } from '@foliwake/release-formats/site-config';
import { operationResult, operationResultSchema } from '../../dist/core/operation-result.js';
import { rollbackSitemap } from '../../dist/operations/rollback-sitemap.js';
import { codeFileKey } from '../../dist/publish/records.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, live, open, readJson } from './helpers.js';
import { ASKS, losingStore, sitemapSite } from './sitemap-site.js';

after(cleanupAll);

const LIVE_URL = 'https://www.example.com';
const OPEN = 'version: 1\nallow: ["/**"]\n';
const CLOSED_B = `${OPEN}deny: ["/b"]\n`;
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

/** Live and a release to go back to, as `channels.rollbackChanges` reads them. */
async function sidesOf(store, to) {
  const sideOf = async (id) => {
    const sr = await readJson(store, `site-releases/${id}.json`);
    return { id, sr, cr: await readJson(store, `content-releases/${sr.content_release}.json`) };
  };
  return [await sideOf((await live(store)).ref.site_release), await sideOf(to)];
}

test('the question before a rollback is the one the rollback asks, and its yes is taken', async (t) => {
  const { store, publisher, release } = await sitemapSite(t);
  committed(await release(asking(OPEN)));
  const first = (await live(store)).ref.site_release;
  committed(await release(asking(CLOSED_B)));
  const asked = await rollbackSitemap({ liveUrl: LIVE_URL }, store, ...(await sidesOf(store, first)));
  assert.deepEqual([asked.isOff, asked.wider.count, asked.wider.examples], [false, 1, ['/b']]);

  const refused = told(await publisher.rollback({ to: first, requestedBy: 'test' }));
  assert.equal(refused.code, 'SITEMAP_WIDER');
  assert.deepEqual(refused.widerSitemap, asked.wider);
  const yes = { acceptWiderSitemap: asked.wider.accept };
  committed(await publisher.rollback({ to: first, requestedBy: 'test', ...yes }));
  const again = await rollbackSitemap({ liveUrl: LIVE_URL }, store, ...(await sidesOf(store, first)));
  assert.deepEqual(again, { wider: null, isOff: false });
});

test('there is no question without a sitemap, and with damaged live code the answer says that it is left out', async (t) => {
  const { store, gone } = losingStore(createMemoryStore());
  const { release } = await sitemapSite(t, { store });
  const plain = (await live(store)).ref.site_release;
  const { codeRelease } = committed(await release(asking(OPEN)));
  const listed = (await live(store)).ref.site_release;
  assert.equal(await rollbackSitemap({ liveUrl: LIVE_URL }, store, ...(await sidesOf(store, plain))), null);
  gone.add(codeFileKey(codeRelease, SITE_FILE));
  const { codeRelease: later } = await release(asking(`${OPEN}# later\n`));
  gone.clear();
  gone.add(codeFileKey(later, 'access.yaml'));
  const asked = await rollbackSitemap({ liveUrl: LIVE_URL }, store, ...(await sidesOf(store, listed)));
  assert.deepEqual(asked, { wider: null, isOff: true });
});
