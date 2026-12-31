// The sitemap of site.yaml as it is delivered, by a Node origin and by the Worker's origin behind the read broker: each
// answer is decided from what is live at that moment, and no copy outlives a page that was closed or unpublished.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';

import { createReadBroker } from '@foliwake/origin/read-broker';
import { readGrants, startOrigin } from '@foliwake/origin/server';
import { sitemapKey } from '@foliwake/release-formats/indexes';
import { compileGlob } from '@foliwake/release-formats/query';
import { SITE_FILE } from '@foliwake/release-formats/site-config';
import { sitemapManifestKey } from '@foliwake/release-formats/sitemap-files';
import { canonicalBytes, digestBytes } from '../../dist/shared/canonical.js';
import { codeFileKey, siteReleaseKey } from '../../dist/publish/records.js';
import { StoreError } from '../../dist/store/errors.js';
import { cleanupAll, live } from './helpers.js';
import { ASKS, liveSitemap, sitemapSite } from './sitemap-site.js';

after(cleanupAll);

const ORIGIN = 'https://www.example.com';
const OPEN = 'version: 1\nallow: ["/**"]\n';
const rules = (access) => ({ [SITE_FILE]: ASKS, 'access.yaml': access });
const committed = (result) => {
  assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  return result;
};

/** A cache that keeps everything it may, for ever. */
function keepingCache() {
  const entries = new Map();
  return {
    entries,
    match: async (key) => entries.get(key) ?? null,
    put: (key, response) => void entries.set(key, response),
  };
}

async function listen(t, options) {
  const logged = [];
  const server = await startOrigin({ port: 0, channel: 'live', log: (text) => logged.push(text), ...options });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const ask = async (route, { method = 'GET', headers = {} } = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${route}`, { method, headers });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
  return { ask, logged };
}

const nodeOrigin = (t, store, options = {}) => listen(t, { store, liveUrl: ORIGIN, ...options });

/** The origin as the delivery Worker runs it; `deny`: its emergency restrictions, which a test may change. */
async function workerOrigin(t, store, { liveUrl = ORIGIN, verifyToken = async () => false } = {}) {
  const deny = [];
  const broker = createReadBroker({ store, site: 'local', verifyToken, emergencyDeny: deny });
  // As the Worker's store over the broker: a refusal is a store that does not answer.
  const refused = (error) => {
    throw new StoreError('unavailable', error.message);
  };
  const viaBroker = { get: (key) => broker.read(key, readGrants.getStore() ?? null).catch(refused) };
  const cache = keepingCache();
  const access = { verifyToken, emergencyDeny: deny };
  const origin = await listen(t, { store: viaBroker, access, responseCache: cache, liveUrl });
  return { ...origin, broker, cache, deny };
}

const FILES = ['/sitemap.xml', '/sitemap-1.xml'];

/** Every way to ask for the files: none may answer with a sitemap, or say that a copy is still good. */
async function assertNone({ ask }, etags, status = 404) {
  for (const route of FILES) {
    for (const options of [{}, { method: 'HEAD' }, { headers: { 'If-None-Match': etags[route] } }]) {
      const res = await ask(route, options);
      assert.equal(res.status, status, `${route} ${JSON.stringify(options)}`);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.equal(res.headers.get('etag'), null);
      assert.doesNotMatch(res.text, /<loc>/);
    }
  }
}

async function assertShown({ ask }, paths) {
  const etags = {};
  const listed = [];
  for (const route of FILES) {
    const res = await ask(route);
    assert.equal(res.status, 200, route);
    assert.equal(res.headers.get('content-type'), 'application/xml; charset=utf-8');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    for (const header of ['cdn-cache-control', 'cache-tag', 'x-cache']) assert.equal(res.headers.get(header), null);
    etags[route] = res.headers.get('etag');
    const head = await ask(route, { method: 'HEAD' });
    assert.deepEqual([head.status, head.text, head.headers.get('etag')], [200, '', etags[route]]);
    assert.equal(head.headers.get('content-length'), String(Buffer.byteLength(res.text)));
    assert.equal((await ask(route, { headers: { 'If-None-Match': etags[route] } })).status, 304);
    listed.push(...[...res.text.matchAll(/<loc>([^<]*)<\/loc>/g)].map(([, url]) => url));
  }
  assert.deepEqual(listed, [`${ORIGIN}/sitemap-1.xml`, ...paths.map((path) => ORIGIN + path)]);
  return etags;
}

test('one release gives the same bytes on Node and on the Worker, and no other address answers', async (t) => {
  const { store, release } = await sitemapSite(t);
  committed(await release(rules(OPEN)));
  const node = await nodeOrigin(t, store);
  const worker = await workerOrigin(t, store);
  for (const origin of [node, worker]) await assertShown(origin, ['/a', '/b']);
  for (const route of FILES) {
    const [one, other] = [await node.ask(route), await worker.ask(route)];
    assert.deepEqual([one.text, one.headers.get('etag')], [other.text, other.headers.get('etag')]);
  }
  for (const route of ['/sitemap-0.xml', '/sitemap-01.xml', '/sitemap-2.xml', '/sitemap-1-1.xml', '/other.xml']) {
    assert.equal((await node.ask(route)).status, 404, route);
    assert.equal((await worker.ask(route)).status, 404, route);
  }
  assert.equal([...worker.cache.entries.values()].filter(({ body }) => String(body).includes('<loc>')).length, 0);
});

for (const [name, start] of Object.entries({ Node: nodeOrigin, Worker: workerOrigin })) {
  describe(`${name}: after it was read`, () => {
    test('a page that was unpublished, and a page that the rules close now, are out at once', async (t) => {
      const { store, publisher, release } = await sitemapSite(t);
      committed(await release(rules(OPEN)));
      const origin = await start(t, store);
      const before = await assertShown(origin, ['/a', '/b']);
      committed(await release(rules(`${OPEN}deny: ["/b"]\n`)));
      const now = await assertShown(origin, ['/a']);
      assert.notEqual(now['/sitemap-1.xml'], before['/sitemap-1.xml']);
      const stale = { headers: { 'If-None-Match': before['/sitemap-1.xml'] } };
      assert.equal((await origin.ask('/sitemap-1.xml', stale)).status, 200, 'the old copy is not confirmed');
      committed(await publisher.unpublish({ pages: ['a'], requestedBy: 'test' }));
      await assertNone(origin, now);
    });

    test('a rollback to code that asks for none, and a deny of one part, take it away', async (t) => {
      const { store, publisher, plain, release } = await sitemapSite(t);
      committed(await release(rules(OPEN)));
      const origin = await start(t, store);
      const etags = await assertShown(origin, ['/a', '/b']);
      committed(await release(rules(`${OPEN}deny: ["/sitemap-1.xml"]\n`)));
      await assertNone(origin, etags);
      committed(await release(rules(OPEN)));
      await assertShown(origin, ['/a', '/b']);
      committed(await publisher.rollbackCode({ to: plain, requestedBy: 'test' }));
      await assertNone(origin, etags);
    });

    test('another live address, or none, closes it until the next publication; the log says so once', async (t) => {
      const { store, release } = await sitemapSite(t);
      committed(await release(rules(OPEN)));
      for (const liveUrl of ['https://new.example.com', null]) {
        const origin = await start(t, store, { liveUrl });
        await assertNone(origin, { '/sitemap.xml': '*', '/sitemap-1.xml': '*' });
        const said = origin.logged.filter((line) => line.includes('is not shown'));
        assert.equal(said.length, 1, said.join('\n'));
        assert.match(said[0], /made for https:\/\/www\.example\.com, and the live address is .*publish again/);
      }
    });
  });
}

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
  await assertNone(worker, etags, 403);
  for (const key of files) await assert.rejects(worker.broker.read(key, grant), /refused/, key);
  worker.deny.pop();
  await assertShown(worker, ['/a', '/b']);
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
  committed(await release({ [SITE_FILE]: ASKS, 'access.yaml': 'version: 1\nallow: ["/x"]\n' }));
  const bearer = { headers: { Authorization: 'Bearer any' } };
  assert.doesNotMatch((await ask('/sitemap-1.xml', bearer)).text, /<loc>/);
});

/** The site release that is live, stored with changes: a record that no publication of this engine makes. */
function withRelease(store, id, change) {
  const key = siteReleaseKey(id);
  return {
    ...store,
    async get(wanted, ...rest) {
      const found = await store.get(wanted, ...rest);
      if (wanted !== key || found.status !== 'ok') return found;
      const record = JSON.parse(found.body.toString('utf8'));
      return { ...found, body: canonicalBytes(change(record)) };
    },
  };
}

/** `store`, where one key has other bytes, or none. */
const withObject = (store, key, body) => ({
  ...store,
  async get(wanted, ...rest) {
    const found = await store.get(wanted, ...rest);
    if (wanted !== key) return found;
    return body === null ? { status: 'missing' } : { ...found, body: Buffer.from(body) };
  },
});

test('records that are damaged or do not belong together show nothing', async (t) => {
  const { store, release } = await sitemapSite(t);
  const { codeRelease } = committed(await release(rules(OPEN)));
  const { ref, sr } = await live(store);
  const { entry, manifest } = await liveSitemap(store);
  const access = codeFileKey(codeRelease, 'access.yaml');
  const manifestKey = sitemapManifestKey(entry.manifest);
  const otherRules = canonicalBytes({ ...manifest, access: digestBytes(Buffer.from('other')) });
  await store.putCreateOnly(sitemapManifestKey(digestBytes(otherRules)), otherRules, 'application/json');
  const changed = (more) =>
    withRelease(store, ref.site_release, () => ({ ...sr, sitemap_files: { ...entry, ...more } }));
  for (const [what, damaged] of Object.entries({
    'no access.yaml': withObject(store, access, null),
    'another access.yaml': withObject(store, access, `${OPEN}deny: []\n`),
    'no manifest': withObject(store, manifestKey, null),
    'another manifest': withObject(store, manifestKey, '{}'),
    'a manifest of other rules': changed({ manifest: digestBytes(otherRules) }),
    'a manifest of another target': changed({ target: '/map.xml' }),
    'a part with other bytes': withObject(store, sitemapKey(manifest.parts[0][1]), '<urlset/>'),
  })) {
    for (const start of [nodeOrigin, workerOrigin]) {
      const { ask } = await start(t, damaged);
      const res = await ask(what.includes('target') ? '/map-1.xml' : '/sitemap-1.xml');
      assert.ok([404, 503].includes(res.status), `${what}: ${res.status}`);
      assert.equal(res.headers.get('cache-control'), 'no-store', what);
      assert.doesNotMatch(res.text, /<loc>/, what);
    }
  }
});

test('a Worker shows none for code without access rules, whoever built it', async (t) => {
  const { store, release } = await sitemapSite(t);
  committed(await release());
  assert.ok(await liveSitemap(store), 'built for a delivery that does not close pages');
  await assertShown(await nodeOrigin(t, store), ['/a', '/b']);
  await assertNone(await workerOrigin(t, store), { '/sitemap.xml': '*', '/sitemap-1.xml': '*' });
});

test('preview and branch hosts have none, and nothing is read for the answer', async (t) => {
  const { store, publisher, release } = await sitemapSite(t);
  committed(await release(rules(OPEN)));
  assert.equal((await publisher.preview({ requestedBy: 'test' })).state, 'done');
  const reads = [];
  const counting = { ...store, get: (key, ...rest) => (reads.push(key), store.get(key, ...rest)) };
  const preview = await listen(t, { store: counting, channel: 'preview' });
  for (const route of FILES) {
    const res = await preview.ask(route);
    assert.deepEqual([res.status, res.text], [404, 'Not found\n']);
  }
  assert.deepEqual(reads, []);
  assert.equal((await preview.ask('/a')).status, 200);
});

test('a copy that an older engine left in the cache of a Worker is not used, a 404 neither', async (t) => {
  const { store, release } = await sitemapSite(t);
  committed(await release(rules(OPEN)));
  const worker = await workerOrigin(t, store);
  const asked = [];
  const old = (key) => {
    asked.push(key);
    const headers = { 'Cache-Control': 'public, max-age=0' };
    return { status: 404, headers, body: Buffer.from('old'), freshUntil: Date.now() + 60_000, closed: false, tags: [] };
  };
  worker.cache.match = async (key) => old(key);
  await assertShown(worker, ['/a', '/b']);
  assert.equal((await worker.ask('/other.xml')).text, 'Not found\n');
  assert.deepEqual(asked, []);
});
