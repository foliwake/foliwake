// A large indexed file behind a real Varnish, with each VCL the engine writes (config/varnish/*.vcl.template): every
// request for it is passed, so the origin sees the range as it was sent, sends only that part, and no whole copy
// exists that could answer a later request (releases-delivery.md §8.6.8). A proxy between the two records what
// Varnish asks for and can play an origin that still sends the file whole. Needs Docker; without it these tests fail.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';

import { startSitesOrigin, storeAssetStreams } from '@foliwake/origin/server';

import { renderSitesVcl, renderVcl } from '../../dist/cdn/varnish.js';
import { assertPartsOnly, assertRefused, refusedRequests } from '../helpers/ranges-only-cases.js';
import { rangesOnlyFiles, rangesOnlyStore, request } from '../helpers/ranges-only-site.js';
import { startVarnish } from '../helpers/varnish.js';

const T = { timeout: 120_000 };
const HOST = 'parts.localhost';
const files = rangesOnlyFiles();
const { large, small, audio } = files;
const IMMUTABLE = 'public, max-age=31536000, immutable';

/** Records each request; with `whole` set, answers it with that file, cacheable, as an origin without the rule. */
function recordingProxy(targetPort) {
  const proxy = { seen: [], whole: null };
  const answerWhole = (res, file) => {
    res.writeHead(200, { 'Cache-Control': IMMUTABLE, ETag: file.etag, 'X-Foliwake-Site': 'parts' });
    res.end(file.bytes);
  };
  const forward = (req, res) => {
    const options = { host: '127.0.0.1', port: targetPort, path: req.url, method: req.method, headers: req.headers };
    const upstream = http.request(options, (up) => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  };
  proxy.server = http.createServer((req, res) => {
    proxy.seen.push({ method: req.method, url: req.url, range: req.headers.range ?? null });
    return proxy.whole ? answerWhole(res, proxy.whole) : forward(req, res);
  });
  return new Promise((resolve) => {
    proxy.server.listen(0, '127.0.0.1', () => resolve(Object.assign(proxy, { port: proxy.server.address().port })));
  });
}

async function startSite() {
  const store = await rangesOnlyStore(files);
  // The single-site VCL sends every request with `Host: live`.
  const site = { id: 'parts', store, assetStreams: storeAssetStreams(store), liveHosts: [HOST, 'live'] };
  return startSitesOrigin({ channel: 'live', port: 0, sites: [site], log() {} });
}

const TEMPLATES = {
  'single-site VCL': (backendPort) => renderVcl({ backendPort, purgeToken: randomBytes(16).toString('hex') }),
  'multi-site VCL': (backendPort) => {
    const sites = [{ id: 'parts', hosts: [HOST], purgeToken: randomBytes(16).toString('hex') }];
    return renderSitesVcl({ backendPort, sites });
  },
};

const PATHS = {
  'the media path': large.path,
  'a query string': `${large.path}?v=1`,
  'an asset prefix': `/news/_fw${large.path}`,
  'an asset prefix and a query string': `/news/_fw${large.path}?v=1&w=2`,
};

for (const [name, render] of Object.entries(TEMPLATES)) {
  describe(`a large indexed file through Varnish, ${name}`, () => {
    let origin;
    let proxy;
    let varnish;
    const ask = (pathname, options) => {
      return request(Number(new URL(varnish.endpoint).port), pathname, { host: HOST, ...options });
    };
    const seenOf = (pathname) => proxy.seen.filter(({ url }) => url === pathname);

    before(async () => {
      origin = await startSite();
      proxy = await recordingProxy(origin.address().port);
      varnish = await startVarnish({ backendPort: proxy.port, vcl: await render(proxy.port) });
      await varnish.waitForProbe();
    }, T);

    after(async () => {
      await varnish?.remove();
      proxy?.server.close();
      origin?.close();
    });

    for (const [where, pathname] of Object.entries(PATHS)) {
      test(`${where}: a range reaches the origin, every time, and a whole GET never gets the file`, T, async () => {
        const Range = 'bytes=500000-500999';
        const before = seenOf(pathname).length;
        for (let time = 1; time <= 2; time += 1) {
          const part = await ask(pathname, { headers: { Range } });
          assert.equal(part.status, 206);
          assert.equal(part.headers['content-range'], `bytes 500000-500999/${large.size}`);
          assert.equal(part.headers['cache-control'], 'no-store');
          assert.equal(part.headers['x-cache'], 'MISS');
          assert.ok(part.body.equals(large.bytes.subarray(500_000, 501_000)));
        }
        assertRefused(await ask(pathname), 'a whole GET after the parts');
        const passed = { method: 'GET', url: pathname, range: Range };
        assert.deepEqual(seenOf(pathname).slice(before), [passed, passed, { ...passed, range: null }]);
      });

      test(`${where}: every request row of the contract`, T, () => {
        return assertPartsOnly((options) => ask(pathname, options), large);
      });

      test(`${where}: a whole copy that Varnish once received is not kept, and answers nobody`, T, async () => {
        proxy.whole = large;
        try {
          assert.equal((await ask(pathname)).body.length, large.size, 'an origin without the rule');
        } finally {
          proxy.whole = null;
        }
        for (const [form, headers] of Object.entries(refusedRequests(large))) {
          assertRefused(await ask(pathname, { headers }), form);
        }
      });
    }

    test('a file of 8 MiB is sent whole, from the origin each time', T, async () => {
      for (let time = 1; time <= 2; time += 1) assert.ok((await ask(small.path)).body.equals(small.bytes));
      assert.equal(seenOf(small.path).length, 2);
    });

    test('other files keep their cached copy, also when only the query names an indexed file', T, async () => {
      const withQuery = `${audio.path}?from=a.fwix`;
      for (const pathname of [audio.path, withQuery]) {
        for (let time = 1; time <= 2; time += 1) assert.equal((await ask(pathname)).body.length, audio.size);
      }
      assert.equal(seenOf(audio.path).length, 1);
      assert.equal(seenOf(withQuery).length, 0, 'the same stored copy');
    });
  });
}
