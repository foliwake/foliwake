import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { startSitesOrigin, BROKER_CONTRACT, WORKER_READ_LIMITS } from '@foliwake/origin/server';
import { brokerEntrypoint, createReadBroker } from '@foliwake/origin/read-broker';
import { branchLabel, branchRefKey, selectionKey } from '@foliwake/release-formats/branches';
import { compileGlob } from '@foliwake/release-formats/query';
import { digestBytes } from '@foliwake/versioned-repository/canonical';
import { redirectKey } from '@foliwake/release-formats/redirect-object';
import { createBrokerStore } from '../../packages/worker-origin/src/broker-store.js';
import { forChannel, servedSite } from '../../dist/server/origin-sites.js';
import { createDevServer } from '../../dist/server/server.js';
import { cleanupAll } from '../publish/helpers.js';
import { committed, workspace } from './publisher.js';
import { origin, requester } from './origin.js';

after(cleanupAll);

async function publish(site, rows, pages = ['new']) {
  await site.table(rows);
  const preview = committed(await site.publisher.preview());
  return committed(await site.publish(preview, pages));
}

test('GET and HEAD use the final page, preserve safe queries and never follow a second rule', async (t) => {
  const site = await workspace(t);
  const get = await origin(t, site.store);
  const first = await publish(site, '/old,/b,308\n/b,/new#here,302\n/café,/new?q=yes,\n/gone,,410');
  const response = await get('/old/?a=2');
  assert.equal(response.status, 308);
  assert.equal(response.headers.location, '/new?a=2#here');
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['x-site-generation'], '2');
  assert.equal((await get('/new')).status, 200);
  assert.equal((await get('/b')).status, 302);
  assert.equal((await get('/old', {}, 'POST')).status, 405);
  assert.equal((await get('/OLD')).status, 404);
  assert.equal((await get('/old.html')).status, 404);
  const head = await get('/cafe%CC%81?b=3', {}, 'HEAD');
  assert.equal(head.status, 301);
  assert.equal(head.headers.location, '/new?q=yes');
  assert.equal(head.body, '');
  const gone = await get('/gone/');
  assert.equal(gone.status, 410);
  assert.equal(gone.headers.location, undefined);
  assert.equal(gone.headers['cache-control'], 'no-store');
  await site.page('old');
  committed(await site.publisher.publish({ pages: ['old'] }));
  assert.equal((await get('/old')).status, 200);
  committed(await site.publisher.rollback({ to: first }));
  assert.equal((await get('/old')).status, 308);
  committed(await site.publisher.rollback({ to: site.initial }));
  assert.equal((await get('/old')).status, 404);
});

test('page reads stay identical with a table and only a miss needs the immutable object', async (t) => {
  const site = await workspace(t);
  const reads = [];
  const observed = { ...site.store };
  for (const name of ['get', 'readBounded', 'getStream']) {
    observed[name] = (key, ...args) => {
      reads.push(key.replace(/sr_[0-9a-f]+/, 'sr'));
      return site.store[name](key, ...args);
    };
  }
  const preview = committed(await site.publisher.preview());
  committed(await site.publisher.publish({ pages: ['new'] }));
  const before = await origin(t, observed);
  assert.equal((await before('/new')).status, 200);
  const expected = reads.splice(0);
  committed(await site.publish(preview));
  const after = await origin(t, observed);
  assert.equal((await after('/new')).status, 200);
  assert.deepEqual(reads.splice(0), expected);
  assert.equal((await after('/old')).status, 301);
  assert.equal((await after('/none')).status, 404);
  assert.equal(reads.filter((key) => key.startsWith('redirects/')).length, 1);
  const key = redirectKey((await site.release()).sr.redirects.digest);
  await site.store.putIfMatch(key, Buffer.from('broken'), (await site.store.get(key)).token);
  const cold = await origin(t, observed);
  assert.equal((await cold('/new')).status, 200);
  assert.equal((await cold('/old')).status, 503);
  assert.equal((await cold('/none')).status, 503);
});

test('a broken or missing destination never holds up pages or produces an external Location', async (t) => {
  const site = await workspace(t);
  const get = await origin(t, site.store);
  await site.table('/bad,//example.net,\n/other,https://example.net,');
  const review = await site.publisher.preview();
  assert.equal(review.redirects.accepted, false);
  committed(await site.publish(committed(review), ['new']));
  assert.equal((await get('/new')).status, 200);
  await site.table('/bad,/missing,\n/old,/new,');
  const preview = committed(await site.publisher.preview());
  committed(await site.publish(preview, [], { acceptRedirectOmissions: true }));
  for (const path of ['/bad', '/other', '//old', '/%2Fold', '/%5cold', '/a/%2e%2e/old', '/old%0D']) {
    const result = await get(path);
    assert.equal(result.status, 404, path);
    assert.equal(result.headers.location, undefined);
  }
  const safe = await get('/old?%0d%0aLocation://example.net', { Host: 'example.net' });
  assert.equal(safe.headers.location, '/new');
  const query = await get('/old?//example.net');
  assert.equal(new URL(query.headers.location, 'https://example.com').origin, 'https://example.com');
  committed(await site.publisher.unpublish({ pages: ['new'] }));
  assert.equal((await get('/old')).status, 404);
});

async function replaceTable(store, id, rows) {
  const key = 'site-releases/' + id + '.json';
  const current = await store.get(key);
  const sr = JSON.parse(current.body);
  const raw = await store.get(redirectKey(sr.redirects.digest));
  const table = { ...JSON.parse(raw.body), rows };
  const bytes = Buffer.from(JSON.stringify(table));
  const digest = digestBytes(bytes);
  await store.putCreateOnly(redirectKey(digest), bytes);
  sr.redirects = { ...sr.redirects, bytes: bytes.length, digest, rows: rows.length };
  await store.putIfMatch(key, Buffer.from(JSON.stringify(sr)), current.token);
}

test('a valid digest cannot authorize an unsafe destination or a runtime circle', async (t) => {
  const site = await workspace(t);
  const id = await publish(site, '/old,/new,');
  const row = (source, destination) => [source, destination, 301, false, 0, 2];
  for (const rows of [
    [row('/old', '//elsewhere.example')],
    [row('/old', '/%5Celsewhere.example')],
    [row('/a', '/old'), row('/old', '/a')],
  ]) {
    await replaceTable(site.store, id, rows);
    const get = await origin(t, site.store);
    const answer = await get('/old');
    assert.equal(answer.status, 503);
    assert.equal(answer.headers.location, undefined);
    assert.equal((await get('/new')).status, 200);
  }
});

const access = 'version: 1\nallow: ["/**"]\ndeny: ["/secret", "/closed", "/locked"]\n';
const verifyToken = async (token, { path }) => token === 'both' || token === path.slice(1);
const grant = (value) => ({ authorization: 'Bearer ' + value });
const rows = '/secret,/new,\n/closed,/locked,\n/public,/locked,\n/open,/new,\n/removed,,410';

async function protectedSite(t) {
  const site = await workspace(t, undefined, { files: { access } });
  await site.page('locked');
  const id = await publish(site, rows, ['new', 'locked']);
  return { ...site, id };
}

for (const worker of [false, true]) {
  test(`${worker ? 'Worker broker' : 'origin'} checks source, aliases, destination and emergency rules`, async (t) => {
    const { store, id, release } = await protectedSite(t);
    const control = { verifyToken, emergencyDeny: ['/new', '/removed'].map(compileGlob) };
    const without = await origin(t, store, { access: { ...control } });
    const comparisons = ['/secret', '/secret/', '/open', '/public', '/closed', '/removed'];
    const expected = new Map();
    // Keep site, path, generation and code identical. Pin the control to a table with unrelated rows.
    const srKey = 'site-releases/' + id + '.json';
    const original = await store.get(srKey);
    await replaceTable(store, id, [['/unrelated', null, 410, false, 0, 2]]);
    for (const path of comparisons) expected.set(path, await without(path));
    const partial = await without('/closed/', grant('closed'));
    await store.putIfMatch(srKey, original.body, (await store.get(srKey)).token);
    let reader = store;
    if (worker) {
      const broker = createReadBroker({ store, site: 'local', ...control, limits: WORKER_READ_LIMITS });
      const rpc = brokerEntrypoint(() => broker);
      reader = createBrokerStore(rpc, WORKER_READ_LIMITS.maxObjectBytes);
      control.redirect = (...args) => rpc.redirect(BROKER_CONTRACT, ...args);
      const key = redirectKey((await release()).sr.redirects.digest);
      await assert.rejects(broker.read(key, { path: '/public', token: 'both' }));
      assert.equal((await broker.readStream(key, null)).status, 'refused');
      for (const path of ['/open', '/removed', '/secret', '/secret/', '/public', '/closed']) {
        assert.equal(await broker.redirect(id, path, null), null);
      }
      assert.equal(await broker.redirect(id, '/closed', 'closed'), null);
      await assert.rejects(broker.redirect('old', '/open', 'both'));
      const rule = await broker.redirect(id, '/closed', 'both');
      assert.deepEqual(rule, { source: '/closed', destination: '/locked', status: 301 });
    }
    const cache = new Map();
    const responseCache = { put: (key, entry) => cache.set(key, entry), match: async (key) => cache.get(key) };
    const get = await origin(t, reader, { access: control, responseCache });
    assert.equal((await get('/secret')).status, 401);
    assert.equal((await get('/removed')).status, 403);
    for (const path of comparisons) assert.deepEqual(await get(path), expected.get(path), path);
    assert.deepEqual(await get('/closed/', grant('closed')), partial);
    const denied = await get('/closed', grant('closed'));
    assert.equal(denied.status, 404);
    assert.equal(denied.headers.location, undefined);
    assert.equal((await get('/public', grant('locked'))).headers.location, '/locked');
    assert.equal((await get('/closed', grant('both'))).headers.location, '/locked');
    assert.equal((await get('/open', grant('both'))).status, 404);
    assert.equal((await get('/public')).status, 404);
  });
}

test('Docker multi-site listeners and authenticated branches use the reviewed table', async (t) => {
  const { store, release } = await protectedSite(t);
  const authToken = 'preview-token-0123456789abcdef0123456789';
  const site = servedSite(
    {
      id: 'local',
      liveHosts: ['live.example.com'],
      previewBaseHost: 'preview.example.com',
      previewToken: authToken,
    },
    store,
  );
  const listen = async (channel) => {
    const sites = forChannel([site], channel);
    return requester(t, await startSitesOrigin({ channel, sites, port: 0 }));
  };
  const live = await listen('live');
  const host = { Host: 'live.example.com' };
  assert.equal((await live('/open', host)).status, 301);
  assert.equal((await live('/public', host)).status, 404);
  assert.equal((await live('/secret', host)).status, 404);
  const get = await listen('preview');
  const { sr } = await release('preview');
  const selection = 'sel_' + '4'.repeat(32);
  const label = branchLabel('feature');
  const add = (key, data) => store.putCreateOnly(key, Buffer.from(JSON.stringify(data)));
  await add(branchRefKey(label), { branch: 'feature', generation: 1, selection });
  await add(selectionKey(label, selection), { branch: 'feature', code_release: sr.code_release, parent: null });
  for (const Host of ['preview.example.com', label + '.preview.example.com']) {
    assert.equal((await get('/open', { Host })).status, 401);
    const authorization = 'Basic ' + Buffer.from('preview:' + authToken).toString('base64');
    const result = await get('/open', { Host, authorization });
    assert.equal(result.status, 301);
    assert.equal(result.headers['x-robots-tag'], 'noindex');
    assert.equal(result.headers['cache-control'], 'no-store, private');
    assert.equal(result.headers['x-code-release'], sr.code_release);
    assert.equal(result.headers.location, '/new');
  }
});

test('working tables take precedence over dev suggestions and missing-file shortcuts', async (t) => {
  const { cwd, table, page } = await workspace(t);
  await page('locked');
  await writeFile(path.join(cwd, 'site.yaml'), 'version: 1\nredirects:\n  from:\n    - path: moves.csv\n');
  await table('/new.html,,410\n/old.php,/new,302\n/new,/bad,');
  const server = createDevServer({ cwd, log() {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const get = requester(t, server);
  assert.equal((await get('/new.html')).status, 410);
  assert.equal((await get('/new')).status, 200);
  assert.equal((await get('/old.php?x=1')).headers.location, '/new?x=1');
  await writeFile(path.join(cwd, 'access.yaml'), 'version: 1\nallow: ["/old.php"]\n');
  assert.equal((await get('/old.php')).status, 404);
  await writeFile(path.join(cwd, 'access.yaml'), 'version: 1\nallow: ["/new", "/new.html"]\n');
  await table('/elsewhere,/new,');
  const suggestion = await get('/new.html');
  assert.equal(suggestion.status, 308);
  assert.equal(suggestion.headers.location, '/new');
  await table('/new.html,/locked,');
  assert.deepEqual(await get('/new.html'), suggestion);
});

test('escaped addresses without a table return the old 404 before access, content, code or table reads', async (t) => {
  const files = { settings: 'version: 1\n', access: 'version: 1\nallow: ["/public"]\n' };
  const { store, initial } = await workspace(t, undefined, { files });
  const control = { verifyToken: async () => assert.fail('no token check for a refused escape') };
  const cache = { match: async () => null, put: () => assert.fail('no-store') };
  for (const options of [{}, { access: control, responseCache: cache }]) {
    const get = await origin(t, store, options);
    store.log.length = 0;
    for (const path of ['/%6Eew', '/foo%2fbar', '/bad%', '/foo%00']) {
      assert.equal((await get(path)).status, 404);
    }
    assert.deepEqual(store.log, []);
    const answer = await get('/foo%20bar', grant('bad'));
    assert.equal(answer.status, 404);
    assert.equal(answer.body, 'Not found\n');
    assert.equal(answer.headers['www-authenticate'], undefined);
    assert.equal(answer.headers['cache-control'], 'no-store');
    assert.deepEqual(store.log.splice(0), [
      ['get', 'refs/live.json'],
      ['get', 'site-releases/' + initial + '.json'],
    ]);
    assert.equal((await get('/caf%C3%A9', {}, 'HEAD')).status, 404);
    assert.deepEqual(store.log.splice(0), [['get', 'refs/live.json']]);
  }
});
