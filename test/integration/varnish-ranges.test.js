// Range through a real Varnish, with each VCL the engine writes: the single-site template
// (`cache:up`) and the multi-site template of `foliwake server` (config/varnish/*.vcl.template). The live origin
// behind it streams its assets and answers ranges itself; a proxy in between records what Varnish asks of it.
// Varnish fetches a cacheable object whole (it drops Range from a fetch) and cuts the range from its own copy,
// which the origin checked against its hash on the way in. Needs Docker; without it these tests fail.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';

import { startSitesOrigin, storeAssetStreams } from '@foliwake/origin/server';
import { createMemoryStore } from '@foliwake/versioned-repository/store';
import { renderSitesVcl, renderVcl } from '../../dist/cdn/varnish.js';
import { releaseObjects } from '../origin-streaming/fake-s3.mjs';
import { startVarnish } from '../helpers/varnish.js';

const SIZE = 1_100_000;
const BYTES = randomBytes(SIZE);
const HASH = createHash('sha256').update(BYTES).digest('hex');
const KEY = `media/${HASH}.mp3`;

/** A file asked first with credentials of one kind: what Varnish passes must not become its cached object. */
function passedFile(credentials) {
  const bytes = randomBytes(4096);
  const hash = createHash('sha256').update(bytes).digest('hex');
  return { credentials, bytes, hash, key: `media/${hash}.mp3` };
}
const PASSED = [passedFile({ Cookie: 'a=b' }), passedFile({ Authorization: 'Bearer not-checked-here' })];
const HOST = 'ranges.localhost';

function recordingProxy(targetPort) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, range: req.headers.range ?? null, ifRange: req.headers['if-range'] ?? null });
    const options = { host: '127.0.0.1', port: targetPort, path: req.url, method: req.method, headers: req.headers };
    const upstream = http.request(options, (up) => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port })),
  );
}

async function siteOrigin() {
  const store = createMemoryStore();
  const { objects } = releaseObjects({ mediaKeys: [KEY, ...PASSED.map(({ key }) => key)] });
  for (const [key, { bytes }] of Object.entries(objects)) await store.putCreateOnly(key, bytes);
  await store.putCreateOnly(KEY, BYTES, 'audio/mpeg');
  for (const { key, bytes } of PASSED) await store.putCreateOnly(key, bytes, 'audio/mpeg');
  // The single-site VCL sends every request with `Host: live`.
  const site = { id: 'ranges', store, assetStreams: storeAssetStreams(store), liveHosts: [HOST, 'live'] };
  return startSitesOrigin({ channel: 'live', port: 0, sites: [site], log() {} });
}

/** The requests for the file that reached the origin (the health probe's are left out). */
const assetFetches = (proxy, key = KEY) => proxy.seen.filter(({ url }) => url === `/${key}`);

function fetchThrough(endpoint, headers = {}, key = KEY) {
  const { port } = new URL(endpoint);
  return new Promise((resolve, reject) => {
    const options = { host: '127.0.0.1', port, path: `/${key}`, headers: { Host: HOST, ...headers } };
    const req = http.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

const TEMPLATES = {
  'single-site VCL': (backendPort) => renderVcl({ backendPort, purgeToken: randomBytes(16).toString('hex') }),
  'multi-site VCL': (backendPort) => {
    const sites = [{ id: 'ranges', hosts: [HOST], purgeToken: randomBytes(16).toString('hex') }];
    return renderSitesVcl({ backendPort, sites });
  },
};

for (const [name, render] of Object.entries(TEMPLATES)) {
  describe(`Range through Varnish, ${name}`, () => {
    let origin;
    let proxy;
    let varnish;

    before(async () => {
      origin = await siteOrigin();
      proxy = await recordingProxy(origin.address().port);
      varnish = await startVarnish({ backendPort: proxy.port, vcl: await render(proxy.port) });
      await varnish.waitForProbe();
    });

    after(async () => {
      await varnish?.remove();
      proxy?.server.close();
      origin?.close();
    });

    test('a range on a miss is 206 with exactly its bytes; Varnish fetched the whole file once', async () => {
      const response = await fetchThrough(varnish.endpoint, { Range: 'bytes=500000-500999' });
      assert.equal(response.status, 206);
      assert.equal(response.headers['content-range'], `bytes 500000-500999/${SIZE}`);
      assert.equal(response.body.length, 1000);
      assert.deepEqual(response.body, BYTES.subarray(500000, 501000));
      assert.deepEqual(
        assetFetches(proxy),
        [{ url: `/${KEY}`, range: null, ifRange: null }],
        'a whole, unconditional fetch',
      );
    });

    test('later ranges, a suffix and If-Range are answered from the cached copy', async () => {
      const before = assetFetches(proxy).length;
      const suffix = await fetchThrough(varnish.endpoint, { Range: 'bytes=-10' });
      assert.equal(suffix.status, 206);
      assert.deepEqual(suffix.body, BYTES.subarray(SIZE - 10));
      const same = await fetchThrough(varnish.endpoint, { Range: 'bytes=0-9', 'If-Range': `"${HASH}"` });
      assert.equal(same.status, 206);
      assert.deepEqual(same.body, BYTES.subarray(0, 10));
      const stale = await fetchThrough(varnish.endpoint, { Range: 'bytes=0-9', 'If-Range': '"another"' });
      assert.equal(stale.status, 200, 'another version: the whole file');
      assert.equal(stale.body.length, SIZE);
      assert.equal(assetFetches(proxy).length, before, 'no request for the file reached the origin');
    });

    test('a range past the end is 416 with the size', async () => {
      const response = await fetchThrough(varnish.endpoint, { Range: `bytes=${SIZE}-` });
      assert.equal(response.status, 416);
      assert.equal(response.headers['content-range'], `bytes */${SIZE}`);
    });

    for (const { credentials, bytes, hash, key } of PASSED) {
      const kind = Object.keys(credentials)[0];
      test(`a request Varnish passes (${kind}) reaches the origin with its Range; its 206 is not kept`, async () => {
        const headers = { ...credentials, Range: 'bytes=10-19', 'If-Range': `"${hash}"` };
        const response = await fetchThrough(varnish.endpoint, headers, key);
        assert.equal(response.status, 206);
        assert.deepEqual(response.body, bytes.subarray(10, 20));
        const passed = { url: `/${key}`, range: 'bytes=10-19', ifRange: `"${hash}"` };
        assert.deepEqual(assetFetches(proxy, key), [passed]);
        const whole = await fetchThrough(varnish.endpoint, {}, key);
        assert.equal(whole.status, 200);
        assert.deepEqual(whole.body, bytes);
        const fetched = { url: `/${key}`, range: null, ifRange: null };
        assert.deepEqual(assetFetches(proxy, key), [passed, fetched], 'fetched whole: nothing was cached');
      });
    }
  });
}
