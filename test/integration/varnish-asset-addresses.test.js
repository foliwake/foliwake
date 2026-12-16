// One stored copy for each immutable asset behind a real Varnish, with each VCL the engine writes
// (config/varnish/*.vcl.template, src/cdn/varnish-assets.ts): the same file under many query strings and many asset
// prefixes is fetched from the origin once. A proxy between the two counts what Varnish asks for: a second stored
// copy would need a second fetch. Needs Docker; without it these tests fail.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';

import { startSitesOrigin, storeAssetStreams } from '@foliwake/origin/server';
import { createMemoryStore } from '@foliwake/versioned-repository/store';

import { renderSitesVcl, renderVcl } from '../../dist/cdn/varnish.js';
import { releaseObjects } from '../origin-streaming/fake-s3.mjs';
import { request } from '../helpers/ranges-only-site.js';
import { startVarnish } from '../helpers/varnish.js';

const T = { timeout: 60_000 };
const HOST = 'assets.localhost';
const SHARED = 'public, max-age=31536000, immutable';
const BROWSER_ONLY = 'private, max-age=31536000, immutable';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function mediaFile(extension, size) {
  const bytes = randomBytes(size);
  const hash = sha256(bytes);
  return { bytes, hash, key: `media/${hash}.${extension}`, path: `/media/${hash}.${extension}` };
}

const CSS = Buffer.from('@font-face { font-family: a; src: url("./a.woff2?v=1"); }\n');
const image = mediaFile('png', 4096);
const ranged = mediaFile('mp3', 300_000);
const other = mediaFile('png', 2048);
const parity = mediaFile('png', 1024);
const banned = mediaFile('png', 512);
const MEDIA = [image, ranged, other, parity, banned];
const { objects, code } = releaseObjects({
  mediaKeys: MEDIA.map(({ key }) => key),
  codeFiles: { 'styles/site.css': `sha256:${sha256(CSS)}` },
});
const stylesheet = { bytes: CSS, hash: sha256(CSS), path: `/code/${code}/styles/site.css` };

const LONGEST_PREFIX = `/${'a'.repeat(96)}/_b`;
const PREFIXES = ['', '/_fw', '/news/_fw', '/zz/_probe', '/a-b/c_d/_e-1', '/news/code/_x', LONGEST_PREFIX];
const QUERIES = ['', '?', '?x=1', '?x=2', '?v=/news/_fw/media/a.png', '?a.b&c=%2F?d'];
const PURGE_TOKEN = randomBytes(16).toString('hex');
const ADDRESSES = PREFIXES.flatMap((prefix) => QUERIES.map((query) => ({ prefix, query })));

async function startSite() {
  const store = createMemoryStore();
  for (const [key, { bytes }] of Object.entries(objects)) await store.putCreateOnly(key, bytes);
  for (const { key, bytes } of MEDIA) await store.putCreateOnly(key, bytes);
  await store.putCreateOnly(stylesheet.path.slice(1), CSS);
  // The single-site VCL sends every request with `Host: live`.
  const site = { id: 'assets', store, assetStreams: storeAssetStreams(store), liveHosts: [HOST, 'live'] };
  return startSitesOrigin({ channel: 'live', port: 0, sites: [site], log() {} });
}

function recordingProxy(targetPort) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    const options = { host: '127.0.0.1', port: targetPort, path: req.url, method: req.method, headers: req.headers };
    const upstream = http.request(options, (up) => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port }));
  });
}

const TEMPLATES = {
  'single-site VCL': (backendPort) => renderVcl({ backendPort, purgeToken: PURGE_TOKEN }),
  'multi-site VCL': (backendPort) => {
    const sites = [{ id: 'assets', hosts: [HOST], purgeToken: PURGE_TOKEN }];
    return renderSitesVcl({ backendPort, sites });
  },
};

for (const [name, render] of Object.entries(TEMPLATES)) {
  describe(`addresses of an immutable asset through Varnish, ${name}`, () => {
    let origin;
    let proxy;
    let varnish;
    const ask = (pathname, options) => {
      return request(Number(new URL(varnish.endpoint).port), pathname, { host: HOST, ...options });
    };
    const askOrigin = (pathname) => request(origin.address().port, pathname, { host: HOST });
    const fetchesNaming = (text) => proxy.seen.filter((url) => url.includes(text));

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

    for (const [kind, file] of Object.entries({ 'media file': image, 'code file': stylesheet })) {
      test(`a ${kind} is one stored copy under every prefix and query string`, T, async () => {
        const invented = `/zz/_first${file.path}?first=1`;
        assert.equal((await ask(invented)).headers['x-cache'], 'MISS', 'an invented address comes first');
        for (const { prefix, query } of ADDRESSES) {
          const address = `${prefix}${file.path}${query}`;
          const answer = await ask(address);
          assert.equal(answer.status, 200, address);
          assert.equal(answer.headers['x-cache'], 'HIT', address);
          assert.ok(answer.body.equals(file.bytes), address);
          assert.equal(answer.headers.etag, `"${file.hash}"`, address);
          assert.equal(answer.headers['cache-control'], query === '' ? SHARED : BROWSER_ONLY, address);
        }
        assert.deepEqual(fetchesNaming(file.hash === image.hash ? image.hash : 'site.css'), [file.path]);
      });
    }

    test('ranges, HEAD and If-None-Match are answered from the one copy', T, async () => {
      const Range = 'bytes=1000-1999';
      const first = `/zz/_probe${ranged.path}?x=1`;
      for (const address of [first, ranged.path, `${ranged.path}?x=2`]) {
        const cacheControl = address.includes('?') ? BROWSER_ONLY : SHARED;
        const part = await ask(address, { headers: { Range } });
        assert.equal(part.status, 206, address);
        assert.equal(part.headers['x-cache'], address === first ? 'MISS' : 'HIT', address);
        assert.equal(part.headers['cache-control'], cacheControl, address);
        assert.equal(part.headers['content-range'], `bytes 1000-1999/${ranged.bytes.length}`);
        assert.ok(part.body.equals(ranged.bytes.subarray(1000, 2000)), address);
        const again = await ask(address, { headers: { Range } });
        assert.equal(again.headers['x-cache'], 'HIT', address);
        assert.equal(again.headers['cache-control'], cacheControl, address);
        const head = await ask(address, { method: 'HEAD' });
        assert.equal(head.status, 200, address);
        assert.equal(head.headers['cache-control'], cacheControl, `HEAD ${address}`);
        const known = await ask(address, { headers: { 'If-None-Match': `"${ranged.hash}"` } });
        assert.equal(known.status, 304, address);
        assert.equal(known.headers['cache-control'], cacheControl, address);
      }
      assert.deepEqual(fetchesNaming(ranged.hash), [ranged.path]);
    });

    test('a client cannot set the mark of a query string itself', T, async () => {
      const headers = { 'X-Asset-Query': '1' };
      for (const passed of [{}, { Cookie: 'session=1' }]) {
        const answer = await ask(image.path, { headers: { ...headers, ...passed } });
        assert.equal(answer.status, 200);
        assert.equal(answer.headers['cache-control'], SHARED, JSON.stringify(passed));
      }
    });

    test('another file has a copy of its own', T, async () => {
      assert.ok((await ask(`/zz/_probe${other.path}?x=1`)).body.equals(other.bytes));
    });

    test('what the origin does not take for an asset is not made one', T, async () => {
      assert.equal((await ask(parity.path)).status, 200, 'the real address is stored');
      const refused = [
        `/a${LONGEST_PREFIX}${parity.path}`,
        `/code/_fw${parity.path}`,
        `/_dev${parity.path}`,
        `/_preview${parity.path}`,
        `/news${parity.path}`,
        `/News/_fw${parity.path}`,
        `/_fw/news${parity.path}`,
        `/_fw/_fw${parity.path}`,
        `/news//_fw${parity.path}`,
        `/news/_fw/${parity.path}`,
        `${parity.path}/`,
      ];
      for (const address of refused) {
        assert.equal((await askOrigin(address)).status, 404, address);
        assert.equal((await ask(address)).status, 404, address);
      }
    });

    test('an address that only resembles a prefixed asset is answered as the origin answers it', T, async () => {
      const paths = ['/_fw', '/_fw/', '/_fw/media', '/_fw/media/', '/_fw/code', '/_fw/code/', '/media/', '/code/'];
      const nested = ['/_fw/media/a/b', '/_fw/code/a', '/_fw/code/cd_1/'];
      const encoded = [`/_fw/media%2F${parity.hash}.png`, `/_fw%2Fmedia/${parity.hash}.png`, '/_fw/media/%2Fa'];
      const compared = ['content-type', 'cache-control', 'cache-tag', 'etag', 'x-foliwake-site'];
      const facts = ({ status, headers, body }) => {
        return { status, body: body.toString(), headers: compared.map((name) => headers[name]) };
      };
      for (const path of [...paths, ...nested, ...encoded]) {
        for (const query of ['', '?', '?x=1', '?/media/a.png']) {
          const address = `${path}${query}`;
          assert.deepEqual(facts(await ask(address)), facts(await askOrigin(address)), address);
        }
      }
    });

    test('a ban by any address of an asset evicts its one copy', T, async () => {
      const prefixed = `/news/_fw${banned.path}`;
      const ban = (path) => ask('/', { method: 'BAN', headers: { 'X-Purge-Token': PURGE_TOKEN, 'X-Ban-Path': path } });
      await ask(banned.path);
      for (const path of [prefixed, banned.path]) {
        for (const address of [banned.path, prefixed]) {
          assert.equal((await ask(address)).headers['x-cache'], 'HIT', `${address} before the ban`);
          assert.equal((await ban(path)).status, 200);
          assert.equal((await ask(address)).headers['x-cache'], 'MISS', `${address} after a ban of ${path}`);
        }
      }
    });

    test('a very long address is answered as the origin answers it', T, async () => {
      const deep = '/a-b'.repeat(1500);
      const long = `/a${'-b'.repeat(3000)}`;
      const query = 'x'.repeat(6000);
      for (const address of [deep, long, `${deep}/_fw${parity.path}`, `${parity.path}?${query}`]) {
        assert.equal((await ask(address)).status, (await askOrigin(address)).status, address.slice(0, 80));
      }
    });

    test('a page address keeps its query string', T, async () => {
      const addresses = ['/no-page?x=1', '/no-page?x=2', '/no-page?next=/_fw/media/a.png'];
      for (const address of addresses) {
        for (const cache of ['MISS', 'HIT']) assert.equal((await ask(address)).headers['x-cache'], cache, address);
      }
      assert.deepEqual(fetchesNaming('/no-page'), addresses);
    });
  });
}
