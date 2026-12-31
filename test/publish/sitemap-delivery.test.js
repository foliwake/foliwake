// The sitemap of site.yaml as it is delivered, by a Node origin and by the Worker's origin behind the read broker: each
// answer is decided from what is live at that moment, and no copy outlives a page that was closed or unpublished.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, describe, test } from 'node:test';

import { brokerEntrypoint, createReadBroker } from '@foliwake/origin/read-broker';
import { WORKER_READ_LIMITS, startOrigin, startSitesOrigin } from '@foliwake/origin/server';
import { sitemapKey } from '@foliwake/release-formats/indexes';
import { compileGlob } from '@foliwake/release-formats/query';
import { SITE_FILE } from '@foliwake/release-formats/site-config';
import { sitemapManifestKey, sitemapRoutes } from '@foliwake/release-formats/sitemap-files';
import { canonicalBytes, digestBytes, sha256Hex } from '../../dist/shared/canonical.js';
import { codeFileKey, siteReleaseKey } from '../../dist/publish/records.js';
import { createBrokerStore } from '../../packages/worker-origin/src/broker-store.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, live } from './helpers.js';
import { ASKS, liveSitemap, losingStore, sitemapSite } from './sitemap-site.js';

after(cleanupAll);

const ORIGIN = 'https://www.example.com';
const OPEN = 'version: 1\nallow: ["/**"]\n';
const rules = (access) => ({ [SITE_FILE]: ASKS, 'access.yaml': access });
const committed = (result) => {
  assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  return result;
};

/** A cache that keeps everything it may, for ever; `calls`: how often it was asked and written. */
function keepingCache() {
  const entries = new Map();
  const cache = {
    entries,
    calls: 0,
    async match(key) {
      cache.calls += 1;
      return entries.get(key) ?? null;
    },
    put(key, response) {
      cache.calls += 1;
      entries.set(key, response);
    },
  };
  return cache;
}

/** One request; `fetch` would not send a Host of its own. */
function request(port, route, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: new Headers(res.headers), text });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function listen(t, options) {
  const logged = [];
  const server = await startOrigin({ port: 0, channel: 'live', log: (text) => logged.push(text), ...options });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const ask = (route, options) => request(port, route, options);
  return { ask, logged };
}

const nodeOrigin = (t, store, options = {}) => listen(t, { store, liveUrl: ORIGIN, sitemaps: true, ...options });

/**
 * The origin as the delivery Worker runs it, over the framed broker and its limits. `deny`: its emergency
 * restrictions, which a test may change.
 */
async function workerOrigin(t, store, options = {}) {
  const { liveUrl = ORIGIN, verifyToken = async () => false, sitemaps = true, cache = keepingCache() } = options;
  const deny = [];
  const readLimits = WORKER_READ_LIMITS;
  const broker = createReadBroker({
    store,
    site: 'local',
    verifyToken,
    emergencyDeny: deny,
    limits: readLimits,
    sitemaps,
  });
  const viaBroker = createBrokerStore(
    brokerEntrypoint(() => broker),
    readLimits.maxObjectBytes,
  );
  const access = { verifyToken, emergencyDeny: deny };
  const origin = { store: viaBroker, access, responseCache: cache, liveUrl, readLimits, sitemaps };
  return { ...(await listen(t, origin)), broker, cache, deny };
}

const BOTH = Object.entries({ Node: nodeOrigin, Worker: workerOrigin });
const FILES = ['/sitemap.xml', '/sitemap-1.xml'];
const ANSWERS = { 403: 'Forbidden\n', 404: 'Not found\n' };

/** Every way to ask for `routes` answers `status`: nothing to keep, no sitemap, and no word that a copy is good. */
async function assertRefused({ ask, cache }, status, etags = {}, routes = FILES) {
  const calls = cache?.calls;
  for (const route of routes) {
    for (const options of [{}, { method: 'HEAD' }, { headers: { 'If-None-Match': etags[route] ?? '*' } }]) {
      const res = await ask(route, options);
      const what = `${route} ${JSON.stringify(options)}`;
      assert.equal(res.status, status, what);
      assert.equal(res.headers.get('cache-control'), 'no-store', what);
      for (const header of ['cdn-cache-control', 'cache-tag', 'etag', 'x-cache', 'www-authenticate'])
        assert.equal(res.headers.get(header), null, `${what}: ${header}`);
      assert.equal(res.headers.get('retry-after'), status === 503 ? '30' : null, what);
      if (options.method === 'HEAD') assert.equal(res.text, '');
      else if (status !== 503) assert.equal(res.text, ANSWERS[status], what);
      else assert.match(res.text, /Temporarily unavailable/, what);
    }
  }
  assert.equal(cache?.calls, calls, 'no cache was asked or written');
}

async function assertShown({ ask, cache }, paths, parts = 1, target = '/sitemap.xml') {
  const calls = cache?.calls;
  const etags = {};
  const listed = [];
  const partRoutes = sitemapRoutes(target, parts).slice(1);
  for (const route of [target, ...partRoutes]) {
    const res = await ask(route);
    assert.equal(res.status, 200, route);
    assert.equal(res.headers.get('content-type'), 'application/xml; charset=utf-8');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    etags[route] = res.headers.get('etag');
    const head = await ask(route, { method: 'HEAD' });
    assert.deepEqual([head.status, head.text, head.headers.get('etag')], [200, '', etags[route]]);
    assert.equal(head.headers.get('content-length'), String(Buffer.byteLength(res.text)));
    const same = await ask(route, { headers: { 'If-None-Match': etags[route] } });
    assert.deepEqual([same.status, same.text], [304, '']);
    for (const { headers } of [res, head, same]) {
      assert.equal(headers.get('cache-control'), 'no-store');
      for (const header of ['cdn-cache-control', 'cache-tag', 'x-cache']) assert.equal(headers.get(header), null);
    }
    listed.push(...[...res.text.matchAll(/<loc>([^<]*)<\/loc>/g)].map(([, url]) => url));
  }
  assert.deepEqual(
    listed,
    [...partRoutes, ...paths].map((path) => ORIGIN + path),
  );
  assert.equal(cache?.calls, calls, 'no cache was asked or written');
  return etags;
}

test('one release gives the same bytes on Node and on the Worker, and no part that it has not', async (t) => {
  const { store, release } = await sitemapSite(t);
  committed(await release(rules(OPEN)));
  const node = await nodeOrigin(t, store);
  const worker = await workerOrigin(t, store);
  const etags = await assertShown(node, ['/a', '/b']);
  assert.deepEqual(await assertShown(worker, ['/a', '/b']), etags);
  for (const route of FILES) assert.equal((await node.ask(route)).text, (await worker.ask(route)).text);
  const others = ['0', '01', '2', '1-1', '50000', '50001'].map((number) => `/sitemap-${number}.xml`);
  for (const origin of [node, worker])
    await assertRefused(origin, 404, {}, [...others, '/other.xml', '/a/sitemap.xml']);
  assert.equal(worker.cache.entries.size, 0, 'nothing is kept, a 404 neither');
});

for (const [name, start] of BOTH) {
  describe(`${name}: after it was read`, () => {
    test('a page that the rules close now is out at once, and with the last page the sitemap', async (t) => {
      const { store, publisher, release } = await sitemapSite(t);
      committed(await release(rules(OPEN)));
      const origin = await start(t, store);
      const before = await assertShown(origin, ['/a', '/b']);
      committed(await release(rules(`${OPEN}deny: ["/b"]\n`)));
      const now = await assertShown(origin, ['/a']);
      const stale = { headers: { 'If-None-Match': before['/sitemap-1.xml'] } };
      assert.equal((await origin.ask('/sitemap-1.xml', stale)).status, 200, 'the old copy is not confirmed');
      committed(await publisher.unpublish({ pages: ['a'], requestedBy: 'test' }));
      await assertRefused(origin, 404, now);
    });

    test('a deny of one part, and a rollback to code that asks for none, take it away', async (t) => {
      const { store, publisher, plain, release } = await sitemapSite(t);
      committed(await release(rules(OPEN)));
      const origin = await start(t, store);
      const etags = await assertShown(origin, ['/a', '/b']);
      committed(await release(rules(`${OPEN}deny: ["/sitemap-1.xml"]\n`)));
      await assertRefused(origin, 404, etags);
      committed(await release(rules(OPEN)));
      await assertShown(origin, ['/a', '/b']);
      committed(await publisher.rollbackCode({ to: plain, requestedBy: 'test' }));
      await assertRefused(origin, 404, etags);
    });

    test('a file that is gone is 503 when it has to be read, and right from a handler that has read it', async (t) => {
      const { store, gone } = losingStore(createMemoryStore());
      const { release } = await sitemapSite(t, { store });
      committed(await release(rules(OPEN)));
      const warm = await start(t, store);
      const etags = await assertShown(warm, ['/a', '/b']);
      const { manifest } = await liveSitemap(store);
      for (const [route, digest] of [
        ['/sitemap.xml', manifest.index],
        ['/sitemap-1.xml', manifest.parts[0][1]],
      ]) {
        gone.add(sitemapKey(digest));
        await assertRefused(await start(t, store), 503, etags, [route]);
      }
      assert.deepEqual(await assertShown(warm, ['/a', '/b']), etags);
    });

    test('another live address, or none, closes it until the next publication; the log says so once', async (t) => {
      const { store, release } = await sitemapSite(t);
      committed(await release(rules(OPEN)));
      for (const liveUrl of ['https://new.example.com', null]) {
        const origin = await start(t, store, { liveUrl });
        await assertRefused(origin, 404);
        const said = origin.logged.filter((line) => line.includes('is not shown'));
        assert.equal(said.length, 1, said.join('\n'));
        assert.match(said[0], /made for https:\/\/www\.example\.com, and the live address is .*publish again/);
      }
    });

    test('an access.yaml that is gone or changed closes it with 503, also for a copy that was good', async (t) => {
      const { store, gone } = losingStore(createMemoryStore());
      const { release } = await sitemapSite(t, { store });
      const { codeRelease } = committed(await release(rules(OPEN)));
      const changes = { body: null };
      const access = codeFileKey(codeRelease, 'access.yaml');
      const origin = await start(
        t,
        withObject(store, access, () => changes.body),
      );
      const etags = await assertShown(origin, ['/a', '/b']);
      gone.add(access);
      await assertRefused(origin, 503, etags);
      gone.clear();
      await assertShown(origin, ['/a', '/b']);
      changes.body = `${OPEN}deny: []\n`;
      await assertRefused(origin, 503, etags);
    });
  });
}

/** A page path after which a part ends (sitemap-build.ts), so that a few pages make more than one part. */
function endingPath(prefix) {
  const isEnd = (path) => Number.parseInt(sha256Hex(path).slice(0, 8), 16) < 2 ** 32 / 5_000;
  for (let i = 0; ; i++) if (isEnd(`/${prefix}${i}`)) return `/${prefix}${i}`;
}

for (const [name, start] of BOTH) {
  test(`${name}: a part that comes is there at once, also for a token, and one that goes is gone`, async (t) => {
    const { store, publisher, write, publish, release } = await sitemapSite(t);
    committed(await release(rules(OPEN)));
    const verifyToken = async () => true;
    const origin = await start(t, store, { ...(start === workerOrigin ? { verifyToken } : {}) });
    const bearer = { headers: { Authorization: 'Bearer any' } };
    assert.equal((await origin.ask('/sitemap-2.xml', bearer)).status, 404);
    const end = endingPath('aa');
    await write('end', { path: end });
    committed(await publish('end'));
    const etags = await assertShown(origin, ['/a', end, '/b'], 2);
    assert.equal((await origin.ask('/sitemap-2.xml', bearer)).status, 200);
    committed(await publisher.unpublish({ pages: ['end'], requestedBy: 'test' }));
    await assertRefused(origin, 404, etags, ['/sitemap-2.xml']);
    await assertShown(origin, ['/a', '/b']);
  });
}

/** Origins of every kind over `store`, with the store reads that the last answer took. */
async function everyKind(t, store, sitemaps) {
  const reads = [];
  const read =
    (get) =>
    (key, ...rest) => (reads.push(key), get(key, ...rest));
  const counted = {
    ...store,
    get: read(store.get),
    getStream: read(store.getStream),
    readBounded: read(store.readBounded),
  };
  const node = await nodeOrigin(t, counted, { sitemaps });
  const worker = await workerOrigin(t, counted, { sitemaps, verifyToken });
  const preview = await listen(t, { store: counted, channel: 'preview', sitemaps });
  const answer = async ({ ask }, route, options) => {
    reads.length = 0;
    const { status, headers, text } = await ask(route, options);
    const kept = Object.fromEntries(
      [...headers].filter(([name]) => !['date', 'connection', 'keep-alive'].includes(name)),
    );
    return { status, headers: kept, text, reads: reads.length };
  };
  return { node, worker, preview, answer };
}

const TOKEN = { headers: { Authorization: 'Bearer good' } };
const BRANCH = { headers: { Host: 'feature.localhost' } };
const verifyToken = async (token) => token === 'good';
const QUERY = 'version: 1\nindices:\n  all: { include: ["/**"], target: /all.json, properties: [title] }\n';
const LEGACY = { 'query.yaml': `${QUERY}sitemap: { source: all }\n`, 'access.yaml': OPEN };

test('without the option every kind of host answers and reads as before, whatever the release declares', async (t) => {
  const { store } = await sitemapSite(t);
  const answers = async (over) => {
    const { answer, ...kinds } = await everyKind(t, over, false);
    const all = {};
    for (const [kind, options, name = kind] of [
      ['node'],
      ['worker'],
      ['worker', TOKEN, 'token'],
      ['preview'],
      ['preview', BRANCH, 'branch'],
    ]) {
      const { status, headers, reads } = await answer(kinds[kind], '/sitemap.xml', options);
      all[name] = [status, headers['cache-control'], reads];
    }
    return all;
  };
  assert.deepEqual(await answers(store), {
    node: [404, 'public, max-age=0', 2],
    worker: [401, 'no-store', 3],
    token: [404, 'private, no-store', 1],
    preview: [404, 'no-store, private', 1],
    branch: [404, 'no-store, private', 0],
  });
  assert.deepEqual(await answers(createMemoryStore()), {
    node: [404, 'no-store', 1],
    worker: [404, 'no-store', 1],
    token: [404, 'no-store', 1],
    preview: [404, 'no-store, private', 1],
    branch: [404, 'no-store, private', 0],
  });
});

test('with the option a site without a sitemap has the same 404 everywhere, and what it reads is known', async (t) => {
  const { store } = await sitemapSite(t);
  const { node, worker, preview, answer } = await everyKind(t, store, true);
  for (const origin of [node, worker]) {
    const reads = [await answer(origin, '/sitemap.xml'), await answer(origin, '/sitemap.xml', TOKEN)];
    assert.deepEqual(
      reads.map((one) => one.reads),
      [2, 1],
      'the reference each time, a release once',
    );
    await assertRefused(origin, 404);
  }
  assert.equal((await answer(preview, '/sitemap.xml', BRANCH)).reads, 0);
  const empty = await everyKind(t, createMemoryStore(), true);
  for (const origin of [empty.node, empty.worker]) {
    const { status, headers, reads } = await empty.answer(origin, '/sitemap.xml');
    assert.deepEqual([status, headers['cache-control'], reads], [404, 'no-store', 1]);
  }
});

test('what a cache kept before the option was on is never used: the old sitemap, a move, a rollback', async (t) => {
  const { store, publisher, release } = await sitemapSite(t, { sitemapOrigin: ORIGIN });
  const { codeRelease: legacy } = committed(await release(LEGACY));
  const cache = keepingCache();
  const before = await workerOrigin(t, store, { verifyToken, cache, sitemaps: false });
  const routes = ['/sitemap.xml', '/sitemap-1.xml', '/map.xml', '/map-1.xml'];
  for (const [i, route] of routes.entries()) {
    await before.ask(route, TOKEN);
    const kept = await before.ask(route, TOKEN);
    assert.deepEqual([kept.status, kept.headers.get('x-cache')], [i === 0 ? 200 : 404, 'HIT'], route);
  }
  const { calls } = cache;
  const node = await nodeOrigin(t, store);
  const worker = await workerOrigin(t, store, { verifyToken, cache });
  const assertNone = async (others = routes) => {
    for (const origin of [node, worker]) await assertRefused(origin, 404, {}, others);
    for (const route of others) assert.equal((await worker.ask(route, TOKEN)).status, 404, route);
  };
  await assertNone();
  committed(await release(rules(OPEN)));
  for (const origin of [node, worker]) await assertShown(origin, ['/a', '/b']);
  await assertNone(['/map.xml', '/map-1.xml']);
  committed(await release({ ...rules(OPEN), [SITE_FILE]: 'version: 1\nsitemap: { target: /map.xml }\n' }));
  for (const origin of [node, worker]) await assertShown(origin, ['/a', '/b'], 1, '/map.xml');
  await assertNone(['/sitemap.xml', '/sitemap-1.xml']);
  committed(await publisher.rollbackCode({ to: legacy, requestedBy: 'test' }));
  await assertNone();
  assert.equal(cache.calls, calls);
});

test('the listener of several sites hands the option to each of them', async (t) => {
  const { store, release } = await sitemapSite(t);
  committed(await release(rules(OPEN)));
  const site = (id, sitemaps) => ({ id, store, liveHosts: [`${id}.localhost`], liveUrl: ORIGIN, sitemaps });
  const sites = [site('one', true), site('other')];
  const server = await startSitesOrigin({ channel: 'live', port: 0, sites, log() {} });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const statusOf = async (id) =>
    (await request(server.address().port, '/sitemap-1.xml', { headers: { Host: `${id}.localhost` } })).status;
  assert.deepEqual([await statusOf('one'), await statusOf('other')], [200, 404]);
  server.replaceSites([site('one'), site('other', true)]);
  assert.deepEqual([await statusOf('one'), await statusOf('other')], [404, 200], 'also when it changes');
});

test('the broker decides on every sitemap for good: no older owner and no token open what it refuses', async (t) => {
  const { store, publisher, release } = await sitemapSite(t, { sitemapOrigin: ORIGIN });
  const { codeRelease: legacy } = committed(await release(LEGACY));
  const xml = sitemapKey((await live(store)).sr.sitemap.digest);
  const grant = { path: '/sitemap.xml', token: 'good' };
  const { broker, deny } = await workerOrigin(t, store, { verifyToken });
  const off = await workerOrigin(t, store, { verifyToken, sitemaps: false });
  const assertClosed = async (what, ...keys) => {
    for (const key of [xml, ...keys]) {
      await assert.rejects(broker.read(key, grant), /refused/, what);
      assert.deepEqual(await broker.readStream(key, grant), { status: 'refused', why: 'key' }, what);
    }
  };
  await assertClosed('the sitemap of query.yaml');
  assert.equal((await off.broker.read(xml, grant)).status, 'ok', 'without the option as before');

  committed(await release(rules(OPEN)));
  const { entry, manifest } = await liveSitemap(store);
  const files = [sitemapManifestKey(entry.manifest), sitemapKey(manifest.index)];
  for (const key of files) assert.equal((await broker.read(key, grant)).status, 'ok');
  deny.push(compileGlob('/b'));
  await assertClosed('an emergency restriction', ...files);
  deny.pop();
  committed(await publisher.rollbackCode({ to: legacy, requestedBy: 'test' }));
  await assertClosed('a rollback', ...files);
});

test('an emergency restriction closes the sitemap at once, in delivery and in the broker by itself', async (t) => {
  const { store, release } = await sitemapSite(t);
  committed(await release(rules(OPEN)));
  const worker = await workerOrigin(t, store);
  const etags = await assertShown(worker, ['/a', '/b']);
  const { entry, manifest } = await liveSitemap(store);
  const files = [sitemapManifestKey(entry.manifest), sitemapKey(manifest.index)];
  const grant = { path: '/sitemap.xml', token: null };
  for (const key of files) assert.equal((await worker.broker.read(key, grant)).status, 'ok', key);
  worker.deny.push(compileGlob('/b'));
  await assertRefused(worker, 403, etags);
  for (const key of files) await assert.rejects(worker.broker.read(key, grant), /refused/, key);
  worker.deny.pop();
  await assertShown(worker, ['/a', '/b']);
});

test('an emergency restriction made after a release holds when either rollback brings that release back', async (t) => {
  const { store, publisher, release } = await sitemapSite(t);
  const { codeRelease } = committed(await release(rules(OPEN)));
  const first = (await live(store)).ref.site_release;
  committed(await release(rules(`${OPEN}deny: ["/b"]\n`)));
  const worker = await workerOrigin(t, store);
  await assertShown(worker, ['/a']);
  worker.deny.push(compileGlob('/b'));
  for (const rollback of [
    () => publisher.rollbackCode({ to: codeRelease, requestedBy: 'test' }),
    () => publisher.rollback({ to: first, requestedBy: 'test' }),
  ]) {
    committed(await rollback());
    assert.deepEqual((await liveSitemap(store)).urls, [`${ORIGIN}/a`, `${ORIGIN}/b`], 'the rules open /b again');
    assert.equal((await worker.ask('/b')).status, 403);
    await assertRefused(worker, 403);
    committed(await release(rules(`${OPEN}deny: ["/b"]\n`)));
  }
  worker.deny.pop();
  await assertShown(worker, ['/a']);
});

test('the broker gives a route its own file only, and a token opens nothing more', async (t) => {
  const { store, release } = await sitemapSite(t);
  committed(await release(rules(OPEN)));
  const first = await liveSitemap(store);
  const { broker, ask } = await workerOrigin(t, store, { verifyToken: async () => true });
  const part = sitemapKey(first.manifest.parts[0][1]);
  const index = sitemapKey(first.manifest.index);
  const read = (key, path, token = null) => broker.read(key, { path, token });
  assert.equal((await read(part, '/sitemap-1.xml')).status, 'ok');
  for (const [key, path] of [
    [part, '/sitemap.xml'],
    [index, '/sitemap-1.xml'],
    [index, '/a'],
    [sitemapManifestKey(first.entry.manifest), '/a'],
    [sitemapManifestKey(`sha256:${'0'.repeat(64)}`), '/sitemap.xml'],
  ]) {
    await assert.rejects(read(key, path, 'token'), /refused/, `${key} for ${path}`);
  }
  await assert.rejects(broker.read(part, null), /refused/);

  committed(await release(rules(`${OPEN}deny: ["/b"]\n`)));
  await assert.rejects(read(part, '/sitemap-1.xml', 'token'), /refused/, 'the part of an earlier release');
  committed(await release(rules('version: 1\nallow: ["/x"]\n')));
  const bearer = { headers: { Authorization: 'Bearer any' } };
  const res = await ask('/sitemap-1.xml', bearer);
  assert.deepEqual([res.status, res.text], [404, 'Not found\n']);
});

/** `store`, where `key` has the bytes `bodyNow()` gives; null: its own. */
function withObject(store, key, bodyNow) {
  const fixed = async (wanted) => {
    const text = wanted === key ? bodyNow() : null;
    return text === null ? null : Buffer.from(text);
  };
  return {
    ...store,
    async get(wanted, ...rest) {
      const [found, body] = [await store.get(wanted, ...rest), await fixed(wanted)];
      return body === null || found.status !== 'ok' ? found : { ...found, body };
    },
    async readBounded(wanted, ...rest) {
      const [found, body] = [await store.readBounded(wanted, ...rest), await fixed(wanted)];
      return body === null || found.status !== 'ok' ? found : { ...found, body };
    },
    async getStream(wanted, ...rest) {
      const [found, body] = [await store.getStream(wanted, ...rest), await fixed(wanted)];
      if (body === null || found.status !== 'ok') return found;
      return { ...found, size: body.length, stream: new Blob([body]).stream() };
    },
  };
}

/** `store`, where `key` is not there. */
function without(store, key) {
  const { store: rest, gone } = losingStore(store);
  gone.add(key);
  return rest;
}

/** The site release that is live, stored with changes: a record that no publication of this engine makes. */
const withRelease = (store, id, record) => withObject(store, siteReleaseKey(id), () => canonicalBytes(record));

test('records that are damaged or do not belong together are an uncacheable 503, on both alike', async (t) => {
  const { store, release } = await sitemapSite(t);
  const { codeRelease } = committed(await release(rules(OPEN)));
  const { ref, sr } = await live(store);
  const { entry, manifest } = await liveSitemap(store);
  const access = codeFileKey(codeRelease, 'access.yaml');
  const manifestKey = sitemapManifestKey(entry.manifest);
  const otherRules = canonicalBytes({ ...manifest, access: digestBytes(Buffer.from('other')) });
  await store.putCreateOnly(sitemapManifestKey(digestBytes(otherRules)), otherRules, 'application/json');
  const changed = (more) => withRelease(store, ref.site_release, { ...sr, sitemap_files: { ...entry, ...more } });
  for (const [what, damaged] of Object.entries({
    'no access.yaml': without(store, access),
    'no manifest': without(store, manifestKey),
    'no part': without(store, sitemapKey(manifest.parts[0][1])),
    'an empty manifest': withObject(store, manifestKey, () => ''),
    'another manifest': withObject(store, manifestKey, () => '{}'),
    'a manifest of other rules': changed({ manifest: digestBytes(otherRules) }),
    'a digest that is none': changed({ manifest: 'sha256:1' }),
    'more parts than there can be': changed({ parts: 50_001 }),
    'a manifest of another target': changed({ target: '/map.xml' }),
    'another number of parts': changed({ parts: 2 }),
    'another number of addresses': changed({ urls: 3 }),
    'no number of addresses': changed({ urls: 'two' }),
    'a part with other bytes': withObject(store, sitemapKey(manifest.parts[0][1]), () => '<urlset/>'),
  })) {
    for (const [name, start] of BOTH) {
      const origin = await start(t, damaged);
      const route = what.includes('target') ? '/map-1.xml' : '/sitemap-1.xml';
      await assertRefused(origin, 503, {}, [route]).catch((error) => {
        throw new Error(`${name}, ${what}: ${error.message}`, { cause: error });
      });
    }
  }
});

test('a release that goes live between delivery and broker is a 503 once, and right the next time', async (t) => {
  const { store, release } = await sitemapSite(t);
  committed(await release(rules(OPEN)));
  const before = canonicalBytes((await live(store)).ref);
  committed(await release(rules(`${OPEN}deny: ["/b"]\n`)));
  let staleReads = 0;
  const racing = withObject(store, 'refs/live.json', () => (staleReads-- > 0 ? before : null));
  const worker = await workerOrigin(t, racing);
  for (const route of FILES) {
    staleReads = 1;
    const res = await worker.ask(route);
    assert.deepEqual([res.status, res.headers.get('cache-control')], [503, 'no-store'], route);
    assert.equal(res.headers.get('retry-after'), '30');
  }
  await assertShown(worker, ['/a']);
  assert.equal(worker.cache.entries.size, 0);
});

test('a Worker shows none for code without access rules, whoever built it', async (t) => {
  const { store, release } = await sitemapSite(t);
  committed(await release());
  assert.ok(await liveSitemap(store), 'built for a delivery that does not close pages');
  await assertShown(await nodeOrigin(t, store), ['/a', '/b']);
  await assertRefused(await workerOrigin(t, store), 404);
});
