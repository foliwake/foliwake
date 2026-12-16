// The query string of an immutable asset, for a cache that keys by the whole address: the origin and the Worker's
// asset cache answer it with the file, for the asking browser only, so that invented query strings cannot fill a
// shared cache. Their own cache holds one entry for a file, whatever prefix or query string it was asked with.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { assetKeyOf, assetPathOf } from '@foliwake/origin/asset-urls';
import { assetCacheKey } from '@foliwake/origin/response-cache';
import { startOrigin, storeAssetStreams } from '@foliwake/origin/server';

import { assetFromCache } from '../../packages/worker-origin/src/asset-response.js';
import { rangesOnlyFiles, rangesOnlyStore, request } from '../helpers/ranges-only-site.js';

const T = { timeout: 60_000 };
const SHARED = 'public, max-age=31536000, immutable';
const BROWSER_ONLY = 'private, max-age=31536000, immutable';
const SITE = 'queries';
const files = rangesOnlyFiles();
const { large, small, audio } = files;
const ADDRESSES = {
  [audio.path]: SHARED,
  [`/news/_fw${audio.path}`]: SHARED,
  [`${audio.path}?x=1`]: BROWSER_ONLY,
  [`${audio.path}?`]: BROWSER_ONLY,
  [`/news/_fw${audio.path}?x=1`]: BROWSER_ONLY,
};

const servers = [];
after(() => servers.forEach((server) => server.close()));

async function originPort({ streams = true, ...options } = {}) {
  const store = await rangesOnlyStore(files);
  const assetStreams = streams ? storeAssetStreams(store) : undefined;
  const settings = { port: 0, channel: 'live', site: SITE, store, assetStreams, log() {}, ...options };
  const server = await startOrigin(settings);
  servers.push(server);
  return server.address().port;
}

/** The origin's response cache, in memory. */
function memoryCache() {
  const entries = new Map();
  return {
    entries,
    match: async (key) => entries.get(key) ?? null,
    put: (key, entry) => entries.set(key, entry),
    putFromStream: async (key, entry, readBody) => entries.set(key, { ...entry, body: await readBody() }),
  };
}

for (const streams of [true, false]) {
  test(`an asset with a query string is for the browser only, ${streams ? 'streamed' : 'read whole'}`, T, async () => {
    const port = await originPort({ streams });
    for (const [address, cacheControl] of Object.entries(ADDRESSES)) {
      const whole = await request(port, address);
      assert.equal(whole.status, 200, address);
      assert.ok(whole.body.equals(audio.bytes), address);
      assert.equal(whole.headers['cache-control'], cacheControl, address);
      const head = await request(port, address, { method: 'HEAD' });
      assert.equal(head.headers['cache-control'], cacheControl, `HEAD ${address}`);
    }
  });
}

test('a range and a 304 say the same as the whole file', T, async () => {
  const port = await originPort();
  for (const [address, cacheControl] of Object.entries(ADDRESSES)) {
    const part = await request(port, address, { headers: { Range: 'bytes=10-19' } });
    assert.equal(part.status, 206, address);
    assert.ok(part.body.equals(audio.bytes.subarray(10, 20)), address);
    assert.equal(part.headers['cache-control'], cacheControl, address);
    const known = await request(port, address, { headers: { 'If-None-Match': audio.etag } });
    assert.equal(known.status, 304, address);
    assert.equal(known.headers['cache-control'], cacheControl, address);
  }
});

test('the origin keeps one shared entry, also when an invented address comes first', T, async () => {
  const responseCache = memoryCache();
  const port = await originPort({ responseCache, streams: false });
  await request(port, `/zz/_probe${audio.path}?x=1`);
  for (const [address, cacheControl] of Object.entries(ADDRESSES)) {
    const hit = await request(port, address);
    assert.equal(hit.headers['x-cache'], 'HIT', address);
    assert.equal(hit.headers['cache-control'], cacheControl, address);
  }
  assert.deepEqual([...responseCache.entries.keys()], [assetCacheKey(SITE, audio.key)]);
  assert.equal(responseCache.entries.get(assetCacheKey(SITE, audio.key)).headers['Cache-Control'], SHARED);
});

test('the asset cache of the Worker: one entry, and the same Cache-Control as the origin', T, async () => {
  const looked = new Set();
  const entry = { headers: { ETag: audio.etag, 'Cache-Control': SHARED }, freshUntil: null, closed: false, tags: [] };
  const edgeCache = {
    async lookup(key) {
      looked.add(key);
      return { response: new Response(audio.bytes), entry };
    },
  };
  const options = { site: SITE, edgeCache, isEmergencyDenied: () => false, maxAssetBytes: audio.size };
  for (const [address, cacheControl] of Object.entries(ADDRESSES)) {
    const url = `https://delivery.example${address}`;
    const hit = await assetFromCache(new Request(url), assetPathOf(new URL(url).pathname), options);
    assert.equal(hit.status, 200, address);
    assert.equal(hit.headers.get('cache-control'), cacheControl, address);
  }
  assert.deepEqual([...looked], [assetCacheKey(SITE, assetKeyOf(audio.path))]);
});

test('everything that is not a shared immutable answer keeps its Cache-Control', T, async () => {
  const live = await originPort();
  const preview = await originPort({ channel: 'preview' });
  const Range = 'bytes=0-9';
  const smallFile = await request(live, `${small.path}?x=1`);
  assert.equal(smallFile.headers['cache-control'], BROWSER_ONLY, 'an indexed file sent whole is an asset like others');
  const cases = [
    ['a part of a large indexed file', live, large.path, { headers: { Range } }, 206, 'no-store'],
    ['an unknown file', live, `/media/${'0'.repeat(64)}.png`, {}, 404, 'no-store'],
    ['a page address', live, '/no-page', {}, 404, 'public, max-age=0'],
    ['an asset on preview', preview, audio.path, {}, 200, 'no-store, private'],
  ];
  for (const [what, port, address, options, status, cacheControl] of cases) {
    for (const query of ['', '?x=1']) {
      const answer = await request(port, `${address}${query}`, options);
      assert.equal(answer.status, status, `${what}${query}`);
      assert.equal(answer.headers['cache-control'], cacheControl, `${what}${query}`);
    }
  }
});
