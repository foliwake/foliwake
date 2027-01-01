// Both Workers in the real local Workers runtime, asked over HTTP, next to the Node origin over the same store:
// each answer of the Worker must be the answer of Node. The other Worker tests run the Workers' code in Node, which
// allows what the runtime refuses (a `fetch` called as a method of another object answered 503 for everything).
// Needs the pinned Wrangler (packages/worker-origin/scripts/wrangler.mjs): see .github/workflows/tests.yml.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { SignJWT, importJWK } from 'jose';
import { startOrigin, storeAssetStreams } from '@foliwake/origin/server';
import { createServiceTokenVerifier, parseServiceTokenKeys } from '@foliwake/origin/service-token';
import { ISSUER, KID, PUBLIC_KEY_SET, SITE, current } from '../helpers/service-token-fixture.js';
import { cleanupAll } from '../publish/helpers.js';
import { ask, assertSameAnswer } from './asking.js';
import { startWorkers } from './runtime.js';
import { CLOSED_PAGE, LIVE_URL, MOVED_FROM, OPEN_PAGE, publishedSite } from './site.js';

after(cleanupAll);

const HIT_TIMEOUT_MS = 20_000;

async function tokenFor(path) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ path })
    .setProtectedHeader({ alg: 'ES256', kid: KID })
    .setIssuer(ISSUER)
    .setAudience(`site:${SITE}`)
    .setIssuedAt(now)
    .setExpirationTime(now + 60)
    .sign(await importJWK(current.privateJwk, 'ES256'));
}

/** The Node delivery of the same store, with the Worker's settings. */
async function nodeDelivery(t, store) {
  const verifyToken = createServiceTokenVerifier({ issuer: ISSUER, keys: parseServiceTokenKeys(PUBLIC_KEY_SET) });
  const server = await startOrigin({
    port: 0,
    store,
    site: SITE,
    channel: 'live',
    liveUrl: LIVE_URL,
    access: { verifyToken, emergencyDeny: [] },
    assetStreams: storeAssetStreams(store),
    log() {},
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

async function bothDeliveries(t) {
  const s3 = await publishedSite(t);
  const node = await nodeDelivery(t, s3.store);
  const settings = { store: s3, site: SITE, tokenIssuer: ISSUER, tokenKeys: PUBLIC_KEY_SET, liveUrl: LIVE_URL };
  const workers = await startWorkers(t, settings);
  /** Asks both; the Worker's answer must be Node's. Returns it. */
  async function same(route, options = {}) {
    const fromNode = await ask(node, route, options);
    const fromWorker = await ask(workers.port, route, options);
    assertSameAnswer(fromWorker, fromNode, `${options.method ?? 'GET'} ${route}`);
    return fromWorker;
  }
  return { same, workerPort: workers.port, faults: s3.faults, log: workers.log };
}

/** GET, HEAD and a GET that names the ETag: the same on both, and 200, 200 without a body, 304. */
async function assertServed(same, route, headers = {}) {
  const got = await same(route, { headers });
  assert.equal(got.status, 200, route);
  assert.ok(got.body.length > 0, route);
  const head = await same(route, { method: 'HEAD', headers });
  assert.deepEqual([head.status, head.body.length], [200, 0], route);
  const again = await same(route, { headers: { ...headers, 'If-None-Match': got.headers.etag } });
  assert.deepEqual([again.status, again.body.length], [304, 0], route);
  return got;
}

/** The runtime's cache keeps an answer after it was sent: asked until it says so, and it is the first answer. */
async function assertKept(port, route, first, headers = {}) {
  const deadline = Date.now() + HIT_TIMEOUT_MS;
  let kept = await ask(port, route, { headers });
  while (kept.headers['x-cache'] !== 'HIT' && Date.now() < deadline) kept = await ask(port, route, { headers });
  assert.equal(kept.headers['x-cache'], 'HIT', `${route}: the cache of the runtime kept it`);
  assertSameAnswer(kept, first, `${route} from the cache`);
}

const textOf = (answer) => answer.body.toString('utf8');
const bearer = async (path) => ({ Authorization: `Bearer ${await tokenFor(path)}` });

/** An address that the home page names, such as its stylesheet. */
async function namedByHome(same, pattern) {
  const html = textOf(await same('/'));
  return pattern.exec(html)?.[1] ?? assert.fail(`no ${pattern} in ${html}`);
}

const PARTS = {
  'the Worker advertises the settings reader in its delivery bundle': async ({ workerPort }) => {
    const nonce = '3'.repeat(32);
    const headers = { 'X-Foliwake-Probe': nonce };
    const reply = await ask(workerPort, '/.well-known/foliwake-redirects', { method: 'HEAD', headers });
    assert.equal(reply.status, 204);
    assert.equal(reply.headers['x-foliwake-settings'], `1 ${SITE} live ${nonce} worker`);
  },

  'a page: GET, HEAD and 304, and again from the cache of the runtime': async ({ same, workerPort }) => {
    const home = await assertServed(same, '/');
    assert.match(textOf(home), /<h1>Welcome<\/h1>/);
    const open = await assertServed(same, OPEN_PAGE);
    await assertKept(workerPort, OPEN_PAGE, open);
  },

  'only content keeps picture priority, including in a cached page': async ({ same, workerPort }) => {
    const plain = await assertServed(same, '/footer.plain.html');
    assert.match(textOf(plain), /alt="Footer" fetchpriority="high"/);
    const home = await assertServed(same, '/');
    const html = textOf(home);
    assert.equal(html.match(/fetchpriority="high"/g)?.length, 1);
    assert.match(html, /<main>[\s\S]*fetchpriority="high"[\s\S]*<\/main>/);
    assert.ok(html.includes(`<footer>\n${textOf(plain).replace(' fetchpriority="high"', '')}\n</footer>`));
    await assertKept(workerPort, '/', home);
    assert.doesNotMatch(textOf(await same(OPEN_PAGE)), /fetchpriority=/);
  },

  'the plain body of a page': async ({ same }) => {
    const plain = await assertServed(same, `${OPEN_PAGE}.plain.html`);
    assert.match(textOf(plain), /Body of open/);
  },

  'a code file, from the store and then from the cache of the runtime': async ({ same, workerPort }) => {
    const route = await namedByHome(same, /href="(\/code\/[^"]+\/styles\/styles\.css)"/);
    const fromStore = await assertServed(same, route);
    await assertKept(workerPort, route, fromStore);
    const head = await ask(workerPort, route, { method: 'HEAD' });
    assert.deepEqual([head.status, head.body.length, head.headers.etag], [200, 0, fromStore.headers.etag]);
    const unchanged = await ask(workerPort, route, { headers: { 'If-None-Match': fromStore.headers.etag } });
    assert.deepEqual([unchanged.status, unchanged.body.length], [304, 0]);
  },

  'a media file: whole, a range of it, and a range beyond its end': async ({ same }) => {
    const route = await namedByHome(same, /<img[^>]* src="(\/media\/[^"]+)"/);
    const whole = await assertServed(same, route);
    const part = await same(route, { headers: { Range: 'bytes=100-299' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers['content-range'], `bytes 100-299/${whole.body.length}`);
    assert.deepEqual(part.body, whole.body.subarray(100, 300));
    const beyond = await same(route, { headers: { Range: `bytes=${whole.body.length}-` } });
    assert.equal(beyond.status, 416);
  },

  'a redirect': async ({ same }) => {
    const moved = await same(`${MOVED_FROM}?a=1`);
    assert.deepEqual([moved.status, moved.headers.location], [301, `${OPEN_PAGE}?a=1`]);
    const head = await same(MOVED_FROM, { method: 'HEAD' });
    assert.deepEqual([head.status, head.headers.location, head.body.length], [301, OPEN_PAGE, 0]);
  },

  'the sitemap: its index and its part': async ({ same }) => {
    const index = await assertServed(same, '/sitemap.xml');
    assert.ok(textOf(index).includes(`<loc>${LIVE_URL}/sitemap-1.xml</loc>`), textOf(index));
    const pages = textOf(await assertServed(same, '/sitemap-1.xml'));
    assert.ok(pages.includes(`<loc>${LIVE_URL}${OPEN_PAGE}</loc>`), pages);
    assert.ok(!pages.includes(CLOSED_PAGE), pages);
    assert.equal((await same('/sitemap-2.xml')).status, 404);
  },

  'a page closed by access.yaml: without a token, with one, and with one for another path': async (deliveries) => {
    const { same, workerPort } = deliveries;
    const refused = await same(CLOSED_PAGE);
    assert.equal(refused.status, 401);
    assert.doesNotMatch(textOf(refused), /Body of lesson/);
    const opened = await assertServed(same, CLOSED_PAGE, await bearer(CLOSED_PAGE));
    assert.match(textOf(opened), /Body of lesson/);
    assert.equal(opened.headers['cache-control'], 'private, no-store');
    assert.equal((await same(CLOSED_PAGE, { headers: await bearer(OPEN_PAGE) })).status, 401);
    await assertKept(workerPort, CLOSED_PAGE, opened, await bearer(CLOSED_PAGE));
    assert.equal((await same(CLOSED_PAGE)).status, 401, 'a kept closed page stays closed');
  },

  'an unknown address': async ({ same }) => {
    assert.equal((await same('/nothing-here')).status, 404);
    assert.equal((await same('/nothing-here', { method: 'HEAD' })).status, 404);
    assert.equal((await same('/code/cd_0/nothing.css')).status, 404);
    assert.equal((await same(OPEN_PAGE, { method: 'POST' })).status, 405);
  },

  'a store that refuses every read': async ({ same, faults }) => {
    faults.failAll = 503;
    try {
      const broken = await same('/never-asked-before');
      assert.equal(broken.status, 503);
      assert.equal(broken.headers['cache-control'], 'no-store');
    } finally {
      faults.failAll = null;
    }
  },
};

test('the Workers in the local Workers runtime answer as the Node origin does', async (t) => {
  const deliveries = await bothDeliveries(t);
  let failed = 0;
  const counted = (part) => () =>
    part(deliveries).catch((error) => {
      failed += 1;
      throw error;
    });
  for (const [name, part] of Object.entries(PARTS)) await t.test(name, counted(part));
  // What the Workers logged says why, such as the runtime's own words for what it refused.
  if (failed > 0) t.diagnostic(`Wrangler and the Workers printed:\n${deliveries.log()}`);
});
