// The one refresh of a site's caches when an engine that delivers the sitemap of site.yaml first runs on it.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { sitemapRefreshOf } from '../../dist/admin/sitemap-refresh.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, dbIn, makeWorkspace, open } from '../publish/helpers.js';
import { sitemapSite } from '../publish/sitemap-site.js';

after(cleanupAll);

/** A cache that notes what it is asked to drop, and refuses while `isDown`. */
function recordingCache() {
  const cache = { kind: 'varnish', target: 'varnish http://cache.invalid', asked: [], isDown: false };
  cache.purge = async ({ allMutable = false }) => {
    if (cache.isDown) throw new Error('the cache does not answer');
    cache.asked.push(allMutable);
  };
  return cache;
}

const siteOf = (ws, more = { token: 'x' }) => ({
  id: 'local',
  dbPath: dbIn(ws),
  cache: { provider: 'varnish', url: 'http://cache.invalid', ...more },
});

test('it is due once, stays owed until the cache confirms, and is never repeated', async (t) => {
  const purger = recordingCache();
  const { ws, store } = await sitemapSite(t, { purger });
  const site = siteOf(ws);
  assert.equal(await sitemapRefreshOf(site), 'due');
  const publisher = await open(ws, store, { purger });
  t.after(() => publisher.close());
  await publisher.runInvalidations({ wait: true });
  purger.asked.length = 0;

  purger.isDown = true;
  const queued = await publisher.refreshForSitemaps();
  assert.equal(queued.kind, 'recovery_purge');
  await publisher.runInvalidations({ wait: true, timeoutMs: 100 });
  assert.equal(await sitemapRefreshOf(site), 'waiting');
  assert.equal(await publisher.refreshForSitemaps(), null, 'queued already');
  assert.deepEqual(purger.asked, []);

  purger.isDown = false;
  const run = await publisher.runInvalidations({ wait: true, timeoutMs: 30_000 });
  assert.equal(run.pending, 0);
  assert.ok(purger.asked.length > 0 && purger.asked.every((isAll) => isAll), JSON.stringify(purger.asked));
  assert.equal(await sitemapRefreshOf(site), 'done');
});

test('a site without a cache, without a live release or without a state database owes nothing', async (t) => {
  const { ws } = await sitemapSite(t);
  assert.equal(await sitemapRefreshOf(siteOf(ws, { tokenFile: '/nowhere' })), 'done');
  const empty = await makeWorkspace();
  assert.equal(await sitemapRefreshOf(siteOf(empty)), 'done');
  const purger = recordingCache();
  const unpublished = await open(empty, createMemoryStore(), { purger });
  t.after(() => unpublished.close());
  assert.equal(await unpublished.refreshForSitemaps(), null);
  assert.deepEqual(purger.asked, []);
  assert.equal(await sitemapRefreshOf(siteOf(empty)), 'done', 'what is published from now on is of this engine');
});
