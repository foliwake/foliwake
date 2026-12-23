// Contract C through the delivery Worker's real entry point (packages/worker-origin/src/index.js, loaded in Node by
// test/helpers/worker-runtime): its URL handling, asset prefixes, its edge cache lookup before the origin, the bridge
// to the Node origin and its store through a real read broker. A private original is never sent: key-shaped paths
// answer `404 no-store`, other forms are no asset and send no byte of it, for GET, HEAD and ranges; a published
// variant is delivered and cached, and no cache entry names the original.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { WORKER_READ_LIMITS, brokerEntrypoint, createReadBroker } from '@foliwake/origin/read-broker';

import { createMemoryStore } from '../../dist/store/memory.js';
import { current } from '../helpers/service-token-fixture.js';
import { closeServers } from '../helpers/worker-runtime/cloudflare-node.js';
import { loadWorker, setWorkerEnv } from '../helpers/worker-runtime/register.js';
import { MARKER, request, startPrivateSite } from './private-site.js';

const CACHE_HOST = 'origin.example.com';

/** The broker Worker's service binding, over a real broker of the site's store. */
function brokerBinding(store) {
  const broker = createReadBroker({ store, site: 'cat', verifyToken: async () => false, limits: WORKER_READ_LIMITS });
  const entry = brokerEntrypoint(() => broker);
  return {
    readAnswer: (...call) => entry.readAnswer(...call),
    headAsset: (key) => broker.headAsset(key),
    openAsset: (key, range) => broker.openAsset(key, range),
  };
}

const store = createMemoryStore();
let site;
let worker;
let settled;

before(async () => {
  site = await startPrivateSite(store);
  const env = {
    SITE: 'cat',
    READ_BROKER: brokerBinding(store),
    CACHE_HOST,
    TOKEN_ISSUER: 'issuer.example.com',
    TOKEN_PUBLIC_JWK: JSON.stringify({ keys: [current.publicJwk] }),
    EMERGENCY_DENY: '[]',
    MAX_ASSET_BYTES: '104857600',
    LIVE_URL: '',
  };
  setWorkerEnv(env);
  worker = await loadWorker();
  ({ settled } = await import('../helpers/worker-runtime/cloudflare-workers.js'));
});
after(async () => {
  await closeServers();
  await site?.close();
});

async function fetchWorker(pathname, { method = 'GET', headers = {} } = {}) {
  const response = await worker.fetch(new Request(`https://cat.example.com${pathname}`, { method, headers }), {}, {});
  const body = Buffer.from(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, body };
}

const READS = [
  { method: 'GET', headers: {} },
  { method: 'HEAD', headers: {} },
  { method: 'GET', headers: { range: 'bytes=0-99' } },
];

/** Paths with the shape of the original's keys: refused before anything is read. */
const KEY_SHAPED = (sha) => [`/media/${sha}.jpg`, `/private/${sha}.jpg`, `/private/${sha}.jpg?download=1`];

/** Other ways to name it: escaped, with dot segments (the URL resolves them), under an asset prefix. */
const OTHER_FORMS = (sha) => [
  `/%70rivate/${sha}.jpg`,
  `/private%2f${sha}.jpg`,
  `/media/../private/${sha}.jpg`,
  `/news/_fw/media/${sha}.jpg`,
  `/news/_fw/private/${sha}.jpg`,
];

test('key-shaped paths answer 404 no-store through the Worker, whole, by range and for headers', async () => {
  for (const pathname of KEY_SHAPED(site.sha)) {
    for (const read of READS) {
      const answer = await fetchWorker(pathname, read);
      const what = `${read.method} ${JSON.stringify(read.headers)} ${pathname}`;
      assert.equal(answer.status, 404, what);
      assert.match(String(answer.headers.get('cache-control')), /no-store/, what);
      assert.ok(!answer.body.includes(MARKER), what);
    }
  }
});

// These are no asset: a page route, closed here (the site has no access rules) or missing.
test('escaped, dot-segment and prefixed forms send no byte of the original', async () => {
  for (const pathname of OTHER_FORMS(site.sha)) {
    for (const read of READS) {
      const answer = await fetchWorker(pathname, read);
      const what = `${read.method} ${JSON.stringify(read.headers)} ${pathname}`;
      assert.ok([401, 404].includes(answer.status), `${what}: ${answer.status}`);
      assert.ok(!answer.body.includes(MARKER), what);
    }
  }
});

test('a published variant is delivered and cached; no cache entry names the original', async () => {
  const [live] = site.hosts;
  const page = await request(live.port, '/', { host: live.host });
  const [variant] = page.body.toString('utf8').match(/\/media\/[0-9a-f]{64}\.[a-z0-9]+/) ?? [];
  assert.ok(variant, 'the page shows a variant');
  for (const attempt of ['first', 'from the cache']) {
    const answer = await fetchWorker(variant);
    assert.equal(answer.status, 200, attempt);
    assert.ok(!answer.body.includes(MARKER), attempt);
    await settled();
  }
  const cached = [...globalThis.caches.entriesOf('foliwake-responses').keys()];
  assert.ok(cached.length > 0, 'the variant is in the edge cache');
  assert.ok(
    cached.every((url) => !url.includes(site.sha)),
    'nothing of the original is cached',
  );
  const prefixed = await fetchWorker(`/news/_fw${variant}`);
  assert.equal(prefixed.status, 200, 'the prefixed form of the variant is the same asset');
});
