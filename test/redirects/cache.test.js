import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { after, test } from 'node:test';
import { mutableTag, pathTag } from '@foliwake/origin/response-cache';
import { startOrigin } from '@foliwake/origin/server';
import { createCloudflarePurger } from '../../dist/cdn/cloudflare.js';
import { createVarnishPurger } from '../../dist/cdn/varnish.js';
import { createPurgerSet } from '../../dist/cdn/purger.js';
import { cacheProbe, checkThroughCache, samplePaths } from '../../dist/cdn/cache-sample.js';
import { cleanupAll, fakeClock } from '../publish/helpers.js';
import { committed, workspace } from './publisher.js';
import { requester } from './origin.js';

after(cleanupAll);

// Only the platform storage and API transport are local. The actual edge adapter serializes and verifies entries.
const platform = 'export const waitUntil = (job) => globalThis.pending.push(job)';
const loader = `export function resolve(id, context, next) {
  if (id !== 'cloudflare:workers') return next(id, context);
  return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(platform)}), shortCircuit: true };
}`;
register('data:text/javascript,' + encodeURIComponent(loader));
const { createEdgeCache } = await import('../../packages/worker-origin/src/edge-cache.js');

function edge() {
  globalThis.pending = [];
  const entries = new Map();
  globalThis.caches = {
    open: async () => ({
      match: async (url) => entries.get(url)?.clone(),
      put: async (url, response) => entries.set(url, response),
      delete: async (url) => entries.delete(url),
    }),
  };
  const purges = [];
  const purger = createCloudflarePurger({
    token: 'example',
    zoneId: 'example',
    fetch: async (_, request) => {
      const { tags } = JSON.parse(request.body);
      purges.push(tags);
      for (const [url, entry] of entries) {
        const marked = entry.headers.get('cache-tag').split(',');
        if (marked.some((tag) => tags.includes(tag))) entries.delete(url);
      }
      return Response.json({ success: true });
    },
  });
  const responseCache = createEdgeCache('cache.example.com');
  const finish = () => Promise.all(globalThis.pending.splice(0));
  return { responseCache, purger, purges, entries, finish };
}

test('a redirect-only commit evicts cached 404s at both spellings through the queue and Worker', async (t) => {
  const cache = edge();
  const clock = fakeClock();
  const bans = [];
  const varnish = createVarnishPurger({
    endpoint: 'http://cache.example.com',
    token: 'example',
    fetch: async (_, { headers }) => {
      bans.push(headers['X-Ban-Path'] ?? 'all');
      return new Response('');
    },
  });
  const purger = createPurgerSet([varnish, cache.purger]);
  const site = await workspace(t, undefined, { purger, now: clock.now });
  const { store, publisher } = site;
  const responseCache = cache.responseCache;
  const server = await startOrigin({ store, port: 0, responseCache });
  const get = requester(t, server);
  const preview = committed(await publisher.preview());
  committed(await publisher.publish({ pages: ['new'] }));
  clock.advance(100);
  await publisher.runInvalidations();
  bans.length = 0;
  for (const path of ['/old', '/old/']) {
    assert.equal((await get(path)).status, 404);
    await cache.finish();
    assert.equal((await get(path + '?x=1')).headers['x-cache'], 'HIT');
  }
  assert.equal(cache.entries.size, 2);
  committed(await site.publish(preview));
  assert.deepEqual(bans, ['/old', '/old/']);
  assert.deepEqual(
    cache.purges.at(-1),
    ['/old', '/old/'].map((path) => pathTag('local', path)),
  );
  assert.equal(cache.entries.size, 0);
  for (const path of ['/old', '/old/']) {
    const hit = await get(path + '?x=1');
    assert.equal(hit.status, 301);
    assert.equal(hit.headers.location, '/new?x=1');
    assert.equal(hit.headers['cache-control'], 'no-store');
  }
  await cache.finish();
  assert.equal(cache.entries.size, 0);
  clock.advance(100);
  await publisher.runInvalidations();
  assert.deepEqual(bans, ['/old', '/old/', '/old', '/old/']);
  await site.table('/old,/new,308');
  committed(await site.publish(committed(await publisher.preview())));
  assert.equal((await get('/old')).status, 308);
  assert.deepEqual(bans.slice(-2), ['/old', '/old/']);
  committed(await publisher.rollback({ to: site.initial }));
  assert.equal((await get('/old')).status, 404);
  assert.ok(cache.purges.at(-1).includes(pathTag('local', '/old')));
  await cache.finish();
});

test('large and encoded migrations purge all mutable entries without sending raw BAN arguments', async (t) => {
  const cache = edge();
  const site = await workspace(t, undefined, { purger: cache.purger });
  const many = Array.from({ length: 51 }, (_, i) => '/old-' + i + ',/new,');
  for (const text of ['/café,/new,', '', many.join('\n')]) {
    await site.table(text);
    committed(await site.publish(committed(await site.publisher.preview()), ['new']));
    assert.deepEqual(cache.purges.at(-1), [mutableTag('local')]);
  }
});

test('cache checks read redirect and gone generations without following the Location', async (t) => {
  const site = await workspace(t);
  await site.table('/Old.html,/new,\n/tmp,/new,302\n/move,/new,308\n/dead,,410');
  const result = await site.publish(committed(await site.publisher.preview()), ['new']);
  committed(result);
  const server = await startOrigin({ store: site.store, port: 0 });
  requester(t, server);
  const seen = [];
  server.on('request', (request) => seen.push(request.url));
  const probe = cacheProbe('http://127.0.0.1:' + server.address().port, 'live.example.com');
  const paths = ['/Old.html', '/tmp', '/move', '/dead'];
  assert.deepEqual(samplePaths(['/Old.html', '/Old.html/'], false, null), ['/Old.html', '/Old.html/']);
  await checkThroughCache(probe, paths, result, false);
  assert.deepEqual(seen, paths);
  await assert.rejects(checkThroughCache(probe, paths, { generation: 3 }, false), /still serves/);
  await assert.rejects(probe('//example.com'), /configured origin/);
});

test('prefix changes, page changes, access changes and rollback purge mutable responses', async (t) => {
  const cache = edge();
  const redirects = { supportsFormat: async () => true };
  const site = await workspace(t, undefined, { redirects, purger: cache.purger });
  const { store, publisher, table, publish, page, prepareCode } = site;
  const server = await startOrigin({ store, port: 0, responseCache: cache.responseCache });
  const get = requester(t, server);
  const path = '/old/later';
  await get(path);
  await cache.finish();
  assert.equal((await get(path)).headers['x-cache'], 'HIT');
  async function refresh(operation, status) {
    cache.purges.length = 0;
    const id = committed(await operation);
    assert.deepEqual(cache.purges.at(-1), [mutableTag('local')]);
    assert.equal((await get(path)).status, status);
    await cache.finish();
    assert.equal(cache.entries.size, 0);
    return id;
  }
  await table('/old/*,/*,');
  await refresh(publish(committed(await publisher.preview()), ['new']), 404);
  await page('later');
  const active = await refresh(publisher.publish({ pages: ['later'] }), 301);
  await refresh(publisher.unpublish({ pages: ['later'] }), 404);
  await refresh(publisher.rollback({ to: active }), 301);
  const access = 'version: 1\nallow: ["/**"]\ndeny: ["/later"]\n';
  const next = await prepareCode('# access\n', { access });
  await refresh(publisher.promoteCode(next), 404);
  await refresh(publisher.rollback({ to: active }), 301);
  await table('/old/*,,410');
  await refresh(publish(committed(await publisher.preview())), 410);
});
