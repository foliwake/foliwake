// Two sites behind one real Varnish 9.0.4 container and one shared
// live listener.
// Each site has its own memory store, publisher and Varnish purger (its own
// purge token). A's publish/unpublish/rollback and code promote/rollback must
// converge on A (including the final purge) while B's cached entries stay
// HITs with unchanged bytes and ETags. Requests use node:http with explicit
// Host headers.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { createVarnishPurger } from '../../dist/cdn/varnish.js';
import { startSitesOrigin } from '@foliwake/origin/server';
import { createPublisher } from '../../dist/publish/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { startSitesVarnish } from '../helpers/varnish-sites.js';
import { createWorkspace } from './helpers.js';

const SETTLE_MS = 600;
const TEXT = { a: 'Site A is here to help', b: 'Site B is here to help' };
const PATHS = ['/help', '/help?utm=x'];
const HOSTS = { a: ['a.localhost', 'www.a.localhost'], b: ['b.localhost'] };

function request(port, pathname, { host, headers = {}, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { host, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, cache: res.headers['x-cache'], etag: res.headers.etag, text: Buffer.concat(chunks).toString('utf8') }),
      );
    });
    req.on('error', reject);
    req.end();
  });
}

const codeIdsIn = (html) => [...new Set([...html.matchAll(/\/code\/(cd_[0-9a-f]+)\//g)].map((m) => m[1]))];

async function readJson(store, key) {
  const result = await store.get(key);
  assert.equal(result.status, 'ok', key);
  return JSON.parse(result.body.toString('utf8'));
}

describe('two sites behind Varnish', () => {
  const site = {};
  let origin;
  let varnish;
  const cached = (id, pathname, options = {}) => request(varnish.port, pathname, { host: HOSTS[id][0], ...options });
  const ban = (headers, host = 'a.localhost') => request(varnish.port, '/', { method: 'BAN', host, headers });
  let bSnapshot;

  async function createSite(id, pages) {
    const workspace = await createWorkspace();
    await workspace.replace('content/help.md', 'We are here to help', TEXT[id]);
    await workspace.write('styles/styles.css', `${await workspace.read('styles/styles.css')}\n/* site ${id} */\n`);
    await workspace.commit(`Site ${id}`);
    const store = createMemoryStore();
    const purges = [];
    const holder = { purger: null };
    const publisher = await createPublisher({
      store,
      dbPath: path.join(workspace.cwd, '.foliwake', 'publisher.sqlite'),
      cwd: workspace.cwd,
      site: id,
      settleDelayMs: SETTLE_MS,
      purger: {
        async purge(call) {
          purges.push({ ...call, at: Date.now() });
          return holder.purger.purge(call);
        },
      },
    });
    return { id, workspace, store, publisher, purges, holder, pages };
  }

  // B: every warmed URL is still a HIT with the same bytes and ETag.
  async function assertBUnchanged(what) {
    for (const pathname of PATHS) {
      const res = await cached('b', pathname);
      assert.equal(res.status, 200, `${what}: B ${pathname}`);
      assert.equal(res.cache, 'HIT', `${what}: B ${pathname} still cached`);
      assert.equal(res.etag, bSnapshot[pathname].etag, `${what}: B ${pathname} ETag`);
      assert.equal(res.text, bSnapshot[pathname].text, `${what}: B ${pathname} bytes`);
      assert.equal(res.headers['x-foliwake-site'], 'b');
    }
  }

  async function warm(id) {
    const snapshot = {};
    for (const pathname of PATHS) {
      await cached(id, pathname);
      const res = await cached(id, pathname);
      assert.equal(res.cache, 'HIT', `${id} ${pathname}`);
      snapshot[pathname] = res;
    }
    return snapshot;
  }

  // A's completed operation: both purge phases sent; A's pages show `check`.
  async function assertAConverged(what, check, { allHtml = false } = {}) {
    await site.a.publisher.runInvalidations({ wait: true });
    const phases = site.a.purges.map((p) => p.phase);
    assert.ok(phases.includes('immediate') && phases.includes('final'), `${what}: immediate and final purge (${phases.join(', ')})`);
    for (const p of site.a.purges) {
      if (allHtml) assert.equal(p.allHtml, true, `${what}: all-HTML purge`);
      else assert.deepEqual(p.urls, ['/help'], `${what}: path purge`);
    }
    assert.equal((await site.a.publisher.status()).pendingInvalidations, 0);
    for (const pathname of PATHS) {
      for (const host of HOSTS.a) {
        const res = await cached('a', pathname, { host });
        check(res, `${what}: A ${host}${pathname}`);
        assert.equal(res.headers['x-foliwake-site'], 'a');
      }
    }
    site.a.purges.length = 0;
  }

  before(async () => {
    site.a = await createSite('a', ['home', 'help']);
    site.b = await createSite('b', ['help']);
    origin = await startSitesOrigin({
      channel: 'live',
      port: 0,
      sites: Object.values(site).map((s) => ({ id: s.id, store: s.store, liveHosts: HOSTS[s.id], previewBaseHost: `preview.${s.id}.localhost` })),
      log() {},
    });
    varnish = await startSitesVarnish({ backendPort: origin.address().port, sites: Object.values(site).map((s) => ({ id: s.id, hosts: HOSTS[s.id] })) });
    for (const s of Object.values(site)) {
      s.holder.purger = createVarnishPurger({ endpoint: varnish.endpoint, token: varnish.tokens[s.id] });
      for (const result of [await s.publisher.init({ requestedBy: 'test' }), await s.publisher.publish({ pages: s.pages, requestedBy: 'test' })]) {
        assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
      }
      await s.publisher.runInvalidations({ wait: true });
      s.purges.length = 0;
    }
    await varnish.waitForProbe();
  });

  after(async () => {
    for (const s of Object.values(site)) {
      s.publisher.close();
      await s.workspace.remove();
    }
    await varnish?.remove();
    await new Promise((resolve) => (origin ? origin.close(resolve) : resolve()));
  });

  test('each site has its own healthy backend probe on the reserved route', async () => {
    const health = await varnish.backendHealth();
    assert.equal(health.site_0, 'healthy', JSON.stringify(health));
    assert.equal(health.site_1, 'healthy', JSON.stringify(health));
    assert.match(varnish.vcl, /GET \/__cache-probe HTTP\/1\.1" "Host: a\.localhost"/);
    assert.match(varnish.vcl, /GET \/__cache-probe HTTP\/1\.1" "Host: b\.localhost"/);
  });

  test('both sites are cached separately; host aliases of one site share entries', async () => {
    const a = await warm('a');
    bSnapshot = await warm('b');
    assert.match(a['/help'].text, new RegExp(TEXT.a));
    assert.match(bSnapshot['/help'].text, new RegExp(TEXT.b));
    assert.notEqual(a['/help'].etag, bSnapshot['/help'].etag);
    for (const host of ['WWW.A.LOCALHOST', 'a.localhost:8080', 'www.a.localhost.:1']) {
      const alias = await cached('a', '/help', { host });
      assert.equal(alias.cache, 'HIT', host);
      assert.equal(alias.etag, a['/help'].etag, host);
    }
    assert.equal((await cached('b', '/')).status, 404, 'B has no home page; A’s is never served for it');
  });

  test('unknown hosts are passed to the origin and never cached', async () => {
    for (const host of ['unknown.localhost', '127.0.0.1', 'preview.a.localhost', 'a.localhost.evil', 'localhost']) {
      for (let i = 0; i < 2; i++) {
        const res = await cached('a', '/help', { host });
        assert.equal(res.status, 404, host);
        assert.equal(res.cache, 'MISS', `${host} request ${i}`);
        assert.equal(res.headers['x-foliwake-site'], undefined);
        assert.doesNotMatch(res.text, /here to help/);
      }
    }
    // Client-supplied routing headers change nothing.
    const forged = await cached('a', '/help', { headers: { 'X-Forwarded-Host': 'b.localhost', 'X-Site': 'b', 'X-Foliwake-Site': 'b' } });
    assert.equal(forged.cache, 'HIT');
    assert.match(forged.text, new RegExp(TEXT.a));
    await assertBUnchanged('after unknown-host requests');
  });

  test('publishing A converges A (including the final purge) and leaves B cached', async () => {
    await site.a.workspace.replace('content/help.md', TEXT.a, 'Site A help, version 2');
    const result = await site.a.publisher.publish({ pages: ['help'], requestedBy: 'test' });
    assert.equal(result.state, 'committed', JSON.stringify(result));
    await assertAConverged('publish', (res, what) => {
      assert.equal(res.status, 200, what);
      assert.match(res.text, /Site A help, version 2/, what);
    });
    await assertBUnchanged('after A publish');
  });

  test('unpublishing and rolling back A converge A and leave B cached', async () => {
    const before = (await readJson(site.a.store, 'refs/live.json')).site_release;
    await warm('a');
    assert.equal((await site.a.publisher.unpublish({ pages: ['help'], requestedBy: 'test' })).state, 'committed');
    await assertAConverged('unpublish', (res, what) => assert.equal(res.status, 404, what));
    await assertBUnchanged('after A unpublish');

    const rolled = await site.a.publisher.rollback({ to: before, requestedBy: 'test' });
    assert.ok(['committed', 'done'].includes(rolled.state), JSON.stringify(rolled));
    await site.a.publisher.runInvalidations({ wait: true });
    for (const pathname of PATHS) {
      const res = await cached('a', pathname);
      assert.equal(res.status, 200, pathname);
      assert.match(res.text, /Site A help, version 2/, pathname);
    }
    assert.equal((await site.a.publisher.status()).pendingInvalidations, 0);
    site.a.purges.length = 0;
    await assertBUnchanged('after A rollback');
  });

  test('promoting and rolling back A’s code purge all of A’s HTML only', async () => {
    const oldCd = (await readJson(site.a.store, `site-releases/${(await readJson(site.a.store, 'refs/live.json')).site_release}.json`)).code_release;
    await warm('a');
    await site.a.workspace.write('styles/styles.css', `${await site.a.workspace.read('styles/styles.css')}\n/* site a, code 2 */\n`);
    await site.a.workspace.commit('A code 2');
    const prepared = await site.a.publisher.prepareCode({ requestedBy: 'test' });
    assert.equal(prepared.state, 'done', JSON.stringify(prepared));
    const promoted = await site.a.publisher.promoteCode({ codeRelease: prepared.codeRelease, requestedBy: 'test' });
    assert.equal(promoted.state, 'committed', JSON.stringify(promoted));
    await assertAConverged('code promotion', (res, what) => assert.deepEqual(codeIdsIn(res.text), [prepared.codeRelease], what), { allHtml: true });
    await assertBUnchanged('after A code promotion');

    await warm('a');
    const back = await site.a.publisher.rollbackCode({ to: oldCd, requestedBy: 'test' });
    assert.equal(back.state, 'committed', JSON.stringify(back));
    await assertAConverged('code rollback', (res, what) => assert.deepEqual(codeIdsIn(res.text), [oldCd], what), { allHtml: true });
    await assertBUnchanged('after A code rollback');
  });

  test('a site’s purge token bans only that site’s objects', async () => {
    await warm('a');
    for (const [headers, host] of [
      [{ 'X-Purge-Token': varnish.tokens.a, 'X-Ban-Path': '/help' }],
      [{ 'X-Purge-Token': varnish.tokens.a, 'X-Ban-All-Html': '1' }],
      [{ 'X-Purge-Token': varnish.tokens.a, 'X-Ban-Path': '/help', 'X-Ban-Site': 'b', 'X-Site': 'b' }],
      [{ 'X-Purge-Token': varnish.tokens.a, 'X-Ban-All-Html': '1', 'X-Ban-Site': 'b' }, 'b.localhost'],
    ]) {
      const res = await ban(headers, host);
      assert.equal(res.status, 200, JSON.stringify(headers));
      await assertBUnchanged(`after A ban ${JSON.stringify(headers)}`);
      assert.equal((await cached('a', '/help')).cache, 'MISS', 'A was banned');
    }
    // Ban expressions cannot be extended through the path.
    assert.equal((await ban({ 'X-Purge-Token': varnish.tokens.a, 'X-Ban-Path': '/help && obj.http.X-Cache-Site == b' })).status, 400);
    assert.equal((await ban({ 'X-Purge-Token': varnish.tokens.a, 'X-Ban-Path': '/help?utm=x' })).status, 400);
    for (const token of [undefined, '', 'x'.repeat(32), `${varnish.tokens.a}x`]) {
      const res = await ban(token === undefined ? { 'X-Ban-All-Html': '1' } : { 'X-Purge-Token': token, 'X-Ban-All-Html': '1' });
      assert.equal(res.status, 403, String(token));
    }
    await assertBUnchanged('after rejected bans');
    // Positive control: B's own token evicts B (path ban covers query variants).
    assert.equal((await ban({ 'X-Purge-Token': varnish.tokens.b, 'X-Ban-Path': '/help' })).status, 200);
    for (const pathname of PATHS) assert.equal((await cached('b', pathname)).cache, 'MISS', pathname);
  });

  test('a failing A store marks only A’s backend sick', async () => {
    site.a.store.injectFault({ op: 'get', key: 'refs/live.json', when: 'before', kind: 'unavailable', times: 10000 });
    try {
      await varnish.waitForProbe();
      const health = await varnish.backendHealth();
      assert.equal(health.site_0, 'sick', JSON.stringify(health));
      assert.equal(health.site_1, 'healthy', JSON.stringify(health));
      assert.equal((await cached('b', '/help')).status, 200);
    } finally {
      site.a.store.clearFaults();
    }
    await varnish.waitForProbe();
    assert.equal((await varnish.backendHealth()).site_0, 'healthy');
  });
});
