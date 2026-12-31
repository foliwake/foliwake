import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, test } from 'node:test';
import { brokerEntrypoint, createReadBroker } from '@foliwake/origin/read-broker';
import { BROKER_CONTRACT, WORKER_READ_LIMITS } from '@foliwake/origin/server';
import { parseRedirectObject, redirectKey, redirectSlot } from '@foliwake/release-formats/redirect-object';
import { canonicalBytes, digestBytes } from '@foliwake/versioned-repository/canonical';
import { createMemoryStore } from '@foliwake/versioned-repository/store';
import { createBrokerStore } from '../../packages/worker-origin/src/broker-store.js';
import { buildRedirectObject, readReleaseRedirects, storeRedirects } from '../../dist/redirects/object.js';
import { cleanupAll, readJson } from '../publish/helpers.js';
import { writePage } from '../sources/helpers.js';
import { origin } from './origin.js';
import { committed, workspace } from './publisher.js';

after(cleanupAll);

const access = 'version: 1\nallow: ["/**"]\ndeny: ["/locked"]\n';
const source = (i) => '/article-' + String(i).padStart(6, '0');
const moves = (count) => Array.from({ length: count }, (_, i) => source(i) + ',/new,');
const redirects = (store) => store.log.filter(([, key]) => key.includes('redirects/'));
const writes = (store) =>
  redirects(store)
    .filter(([op]) => op === 'putCreateOnly')
    .map(([, key]) => key);

test('100,000 exact rows, parts before root before release, one edit and page-only reads', async (t) => {
  const { store, publisher, page, publish, table, release } = await workspace(t);
  const rows = moves(100000);
  await table(rows.join('\n'));
  const preview = committed(await publisher.preview());
  const first = writes(store);
  assert.equal(first.length, 129);
  const root = first.at(-1);
  const position = store.log.findIndex(([, key]) => key === root);
  const record = 'preview/site-releases/' + preview + '.json';
  assert.ok(store.log.findIndex(([, key]) => key === record) > position);
  const live = committed(await publish(preview, ['new']));
  rows[1234] += '302';
  await table(rows.join('\n'));
  store.log.length = 0;
  const next = committed(await publisher.preview({ pages: [], includeRedirects: true }));
  assert.equal(writes(store).length, 2);
  store.log.length = 0;
  committed(await publish(next));
  assert.equal(writes(store).length, 2);
  const current = await release();
  assert.equal(current.rules.get(source(1234)).status, 302);
  assert.equal(writes(store).at(-1), redirectKey(current.sr.redirects.digest));
  await page('new', 'Changed');
  store.log.length = 0;
  committed(await publisher.preview({ pages: ['new'] }));
  assert.equal(redirects(store).length, 1);
  store.log.length = 0;
  committed(await publisher.publish({ pages: ['new'] }));
  assert.equal(redirects(store).length, 1);
  await page('another');
  committed(await publisher.preview({ pages: ['another'] }));
  store.log.length = 0;
  committed(await publisher.publish({ pages: ['another'] }));
  assert.equal(redirects(store).length, 2);
  assert.deepEqual(writes(store), []);
  const key = first[0].slice('preview/'.length);
  const old = await store.get(key);
  await store.putIfMatch(key, Buffer.alloc(old.body.length), old.token);
  assert.equal((await publisher.rollback({ to: live })).code, 'PUBLISH_REDIRECTS_INVALID');
});

async function withHeader(t) {
  const settings = 'version: 1\nredirects:\n  from:\n    - path: moves.csv\nchrome:\n  header: /nav\n';
  const site = await workspace(t, undefined, { files: { settings } });
  await site.page('nav');
  await site.page('reader');
  await site.table('/old,/new,\n/archive/*,,410');
  const preview = committed(await site.publisher.preview());
  committed(await site.publish(preview, ['new', 'nav', 'reader']));
  assert.equal((await site.release()).rules.get('/old').destination, '/new');
  return site;
}

test('new code that uses a redirect target as the site header drops the exact row', async (t) => {
  const { publisher, prepareCode, release } = await withHeader(t);
  const promotion = await prepareCode('chrome:\n  header: /new\n', {});
  committed(await publisher.promoteCode(promotion));
  assert.deepEqual([...(await release()).rules.keys()], ['/archive/*']);
});

test('a page override that hides an unchanged target drops its row in preview and on live', async (t) => {
  const { cwd, publisher, release } = await withHeader(t);
  await writePage(path.join(cwd, 'content'), 'reader.md', {
    id: 'reader',
    pagePath: '/reader',
    extraFrontMatter: 'header: /new\n',
  });
  committed(await publisher.preview({ pages: ['reader'] }));
  assert.deepEqual([...(await release('preview')).rules.keys()], ['/archive/*']);
  committed(await publisher.publish({ pages: ['reader'] }));
  assert.deepEqual([...(await release()).rules.keys()], ['/archive/*']);
});

function buildPair() {
  const make = (source, row) => ({
    source,
    destination: '/new',
    status: 301,
    at: { path: 'moves.csv', tab: null, source: 'content', row },
  });
  const rules = [make('/*', 2), make('/a', 3), make('/b', 4)];
  return buildRedirectObject({ accepted: true, rules, suppressed: new Set(['/a/']), errors: [] });
}

test('a directory binds slot, counts, byte limits, omissions and terminal destinations across parts', async () => {
  const build = buildPair();
  const root = JSON.parse(build.bytes);
  assert.equal(root.parts.length, 2);
  const first = root.parts[0];
  const second = root.parts[1];
  for (const parts of [
    undefined,
    [],
    [second, first],
    [first, first],
    [{ ...first, omitted: 9000 }, second],
    [{ ...first, bytes: 3000000 }, second],
  ]) {
    const bytes = Buffer.from(JSON.stringify({ ...root, parts }));
    const ref = { ...build.manifest, digest: digestBytes(bytes), bytes: bytes.length };
    assert.equal(parseRedirectObject(bytes, ref), null);
  }
  const part = build.parts.find(({ ref }) => ref.slot === redirectSlot('/a'));
  assert.equal(redirectSlot('/a/'), part.ref.slot);
  assert.equal(parseRedirectObject(part.bytes, { ...part.ref, omitted: 0 }), null);
  assert.equal(parseRedirectObject(part.bytes, { ...part.ref, slot: redirectSlot('/b') }), null);
  const changed = JSON.parse(part.bytes);
  changed.rows[0][1] = '/b';
  part.bytes = canonicalBytes(changed);
  Object.assign(part.ref, { bytes: part.bytes.length, digest: digestBytes(part.bytes) });
  build.bytes = canonicalBytes({ ...root, parts: build.parts.map(({ ref }) => ref) });
  Object.assign(build.manifest, { bytes: build.bytes.length, digest: digestBytes(build.bytes) });
  const store = createMemoryStore();
  const release = await storeRedirects(store, '', build);
  await assert.rejects(readReleaseRedirects(store, '', release), { code: 'PUBLISH_REDIRECTS_INVALID' });
});

async function listener(t, raw, worker, cache) {
  const verifyToken = async (token) => token === 'yes';
  const options = { access: { verifyToken }, responseCache: cache, readLimits: WORKER_READ_LIMITS };
  if (!worker) return origin(t, raw, options);
  const broker = createReadBroker({ store: raw, site: 'local', verifyToken, limits: WORKER_READ_LIMITS });
  const rpc = brokerEntrypoint(() => broker);
  options.access.redirect = (...args) => rpc.redirect(BROKER_CONTRACT, ...args);
  return origin(t, createBrokerStore(rpc, WORKER_READ_LIMITS.maxObjectBytes), options);
}

for (const reader of ['Node', 'Node with tokens', 'broker']) {
  test(reader + ' reads equally for cold misses in occupied and empty slots', async (t) => {
    const site = await workspace(t, undefined, { files: { access } });
    await site.page('locked');
    await site.table('/old,/locked,\n/archive/*,,410');
    const preview = committed(await site.publisher.preview());
    committed(await site.publish(preview, ['new', 'locked']));
    assert.equal(redirectSlot('/missing-404'), redirectSlot('/old'));
    assert.notEqual(redirectSlot('/empty'), redirectSlot('/old'));
    const { store } = site;
    const { sr, rules } = await site.release();
    assert.equal(rules.get('/old').destination, '/locked');
    const root = redirectKey(sr.redirects.digest);
    const directory = await readJson(store, root);
    const part = redirectKey(directory.parts[0].digest);
    const start = () => (reader === 'Node' ? origin(t, store) : listener(t, store, reader === 'broker'));
    const counts = [];
    for (const address of ['/missing-404', '/old', '/empty']) {
      const get = await start();
      store.log.length = 0;
      const response = await get(address);
      assert.equal(response.status, 404);
      const keys = redirects(store).map(([, key]) => key);
      assert.deepEqual(keys, [root, part], address);
      counts.push(store.log.length);
    }
    t.diagnostic('Cold reads for no row, hidden row and empty slot: ' + counts.join(', '));
    assert.deepEqual(counts, [counts[0], counts[0], counts[0]]);

    store.injectFault({ op: 'get', key: part, when: 'before', kind: 'integrity' });
    const get = await start();
    assert.notEqual(redirectSlot('/archive/test'), redirectSlot('/old'));
    assert.equal((await get('/archive/test')).status, 410);
  });
}

test('empty slots spread cold reads across the directory and reuse warm parts', async (t) => {
  const site = await workspace(t);
  await site.table('/a,,410\n/b,,410\n/archive/*,,410');
  const preview = committed(await site.publisher.preview());
  committed(await site.publish(preview, ['new']));
  const { store } = site;
  const { sr } = await site.release();
  const root = redirectKey(sr.redirects.digest);
  const { parts } = await readJson(store, root);
  assert.equal(parts.length, 2);
  const get = await origin(t, store);
  const paths = Array.from({ length: 128 }, (_, i) => '/missing-' + i);
  const first = redirectKey(parts[0].digest);
  const second = redirectKey(parts[1].digest);
  for (const [index, expected] of [
    [1, [root, second]],
    [0, [first]],
    [1, []],
  ]) {
    const path = paths.find((path) => {
      const slot = redirectSlot(path);
      return slot % parts.length === index && parts.every((part) => part.slot !== slot);
    });
    assert.ok(path);
    store.log.length = 0;
    assert.equal((await get(path)).status, 404);
    const keys = redirects(store).map(([, name]) => name);
    assert.deepEqual(keys, expected);
  }
});

for (const worker of [false, true]) {
  test((worker ? 'broker' : 'direct') + ' never caches a missing or damaged part or falls through it', async (t) => {
    const site = await workspace(t, undefined, { files: { access } });
    await site.page('locked');
    await site.table('/*,/new,\n/a,/locked,\n/a/,/absent,\n/b,,410');
    const preview = committed(await site.publisher.preview());
    committed(await site.publish(preview, ['new', 'locked'], { acceptRedirectOmissions: true }));
    const { store } = site;
    const { sr } = await site.release();
    const { parts } = await readReleaseRedirects(store, '', sr);
    const key = redirectKey(parts.find(({ ref }) => ref.slot === redirectSlot('/a')).ref.digest);
    let failure = 'missing';
    const raw = {
      ...store,
      async readBounded(name, ...args) {
        if (name === key && failure === 'missing') return { status: 'missing' };
        const answer = await store.readBounded(name, ...args);
        if (name === key && failure) answer.body.fill(0);
        return answer;
      },
    };
    const cached = [];
    const get = await listener(t, raw, worker, { put: (...args) => cached.push(args), match: async () => undefined });
    for (failure of ['missing', 'damaged']) {
      for (const path of ['/a', '/a/']) {
        const answer = await get(path);
        assert.equal(answer.status, 503);
        assert.match(answer.headers['cache-control'], /no-store/);
      }
      assert.equal((await get('/b')).status, 410);
      assert.deepEqual(cached, []);
    }
    failure = null;
    assert.equal((await get('/a')).status, 404);
    assert.equal((await get('/a/')).status, 404);
    const allowed = await get('/a', { authorization: 'Bearer yes' });
    assert.equal(allowed.headers.location, '/locked');
    assert.equal((await get('/new')).status, 200);
  });
}
