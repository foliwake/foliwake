// Contract C over HTTP (docs/contracts/media-catalog.md §8): an original stored at `private/<sha256>.jpg` is never
// sent by a public route. `/media/<its sha256>.jpg` and `/private/…` answer `404 no-store` on live, preview and branch
// hosts, whole, by range and for headers, on the memory store, on the filesystem store the Docker package uses (its
// listeners as `foliwake server` runs them) and through the Worker's delivery over a real read broker. The page's
// picture is delivered only as variants without its EXIF, and no release lists a private key.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { brokerEntrypoint, createReadBroker } from '@foliwake/origin/read-broker';
import { WORKER_READ_LIMITS, startOrigin } from '@foliwake/origin/server';
import { createFilesystemStore } from '@foliwake/versioned-repository/store/filesystem';

import { createBrokerAssetStreams, createBrokerStore } from '../../packages/worker-origin/src/broker-store.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { MARKER, PRIVATE_LIKE_ROUTES, contentReleasesOf, request, startPrivateSite } from './private-site.js';

/** The ways a public route could be asked for the original's bytes. */
const ASKED = (sha) => [
  `/media/${sha}.jpg`,
  `/media/${sha}.jpeg`,
  `/private/${sha}.jpg`,
  `/private/${sha}.jpg?download=1`,
  `/media/../private/${sha}.jpg`,
  `/media/%2e%2e/private/${sha}.jpg`,
  `/%70rivate/${sha}.jpg`,
];

const READS = [
  { method: 'GET', headers: {} },
  { method: 'HEAD', headers: {} },
  { method: 'GET', headers: { range: 'bytes=0-99' } },
];

function assertNotSent(answer, what) {
  assert.equal(answer.status, 404, what);
  assert.match(String(answer.headers['cache-control']), /no-store/, what);
  assert.ok(!answer.body.includes(MARKER), `${what}: no byte of the original`);
}

async function assertNoPublicRoute(site) {
  for (const { name, port, host, headers } of site.hosts) {
    for (const pathname of ASKED(site.sha)) {
      for (const read of READS) {
        const answer = await request(port, pathname, {
          host,
          method: read.method,
          headers: { ...headers, ...read.headers },
        });
        assertNotSent(answer, `${name} ${read.method} ${JSON.stringify(read.headers)} ${pathname}`);
      }
    }
  }
}

const mediaUrlsIn = (html) => [...new Set([...html.matchAll(/\/media\/[0-9a-f]{64}\.[a-z0-9]+/g)].map((m) => m[0]))];

// Every picture a page shows is a variant: delivered, and without the original's EXIF.
async function assertVariantsWithoutExif(site) {
  for (const { name, port, host, headers } of site.hosts) {
    const page = await request(port, '/', { host, headers });
    assert.equal(page.status, 200, name);
    const urls = mediaUrlsIn(page.body.toString('utf8'));
    assert.ok(urls.length > 0, `${name}: the page shows the picture`);
    for (const url of urls) {
      const answer = await request(port, url, { host, headers });
      assert.equal(answer.status, 200, `${name} ${url}`);
      assert.ok(!answer.body.includes(MARKER), `${name} ${url}: no EXIF of the original`);
      assert.ok(!answer.body.includes('Exif\0\0'), `${name} ${url}: no EXIF block at all`);
    }
  }
}

async function assertNoReleaseListsPrivate(store) {
  for (const release of await contentReleasesOf(store)) {
    const keys = Object.values(release.entries).flatMap((entry) => entry.media ?? []);
    assert.ok(keys.length > 0, 'the release lists its variants');
    for (const key of keys) assert.match(key, /^media\/[0-9a-f]{64}\.[a-z0-9]+$/);
  }
}

// Only the shapes of private keys are refused: other routes under `/private/` are served as anywhere else.
async function assertPrivateLikeServed(site) {
  const [live] = site.hosts;
  for (const pathname of PRIVATE_LIKE_ROUTES) {
    const answer = await request(live.port, pathname, { host: live.host });
    assert.equal(answer.status, 200, pathname);
  }
  const index = await request(live.port, '/private/index.json', { host: live.host });
  assert.match(index.body.toString('utf8'), /Private help/);
}

function describeStore(name, openStore) {
  describe(`private originals on the ${name} store`, { timeout: 180_000 }, () => {
    let opened;
    let site;
    before(async () => {
      opened = await openStore();
      site = await startPrivateSite(opened.store);
    });
    after(async () => {
      await site?.close();
      await opened?.close();
    });

    test('no public route sends the original, on live, preview and branch hosts', () => assertNoPublicRoute(site));
    test("the page's picture is a variant without EXIF", () => assertVariantsWithoutExif(site));
    test('no release lists a private key', () => assertNoReleaseListsPrivate(opened.store));
    test('an index, a sitemap and a page under /private/ are still served', () => assertPrivateLikeServed(site));
  });
}

describeStore('memory', async () => ({ store: createMemoryStore(), close: async () => {} }));

describeStore('filesystem', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'foliwake-private-'));
  const store = createFilesystemStore({ root });
  return { store, close: async () => (store.close(), rm(root, { recursive: true, force: true })) };
});

/** The Worker's delivery: its store and asset streams through a real broker over the site's store. */
async function workerOrigin(store) {
  const broker = createReadBroker({ store, site: 'cat', verifyToken: async () => false, limits: WORKER_READ_LIMITS });
  const entry = brokerEntrypoint(() => broker);
  const binding = {
    readAnswer: (...call) => entry.readAnswer(...call),
    headAsset: (key) => broker.headAsset(key),
    openAsset: (key, range) => broker.openAsset(key, range),
  };
  const server = await startOrigin({
    store: createBrokerStore(binding, WORKER_READ_LIMITS.maxObjectBytes),
    assetStreams: createBrokerAssetStreams(binding),
    site: 'cat',
    channel: 'live',
    readLimits: WORKER_READ_LIMITS,
    log() {},
  });
  return { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

describe('private originals through the Worker and a real read broker', { timeout: 180_000 }, () => {
  const store = createMemoryStore();
  let site;
  let worker;
  before(async () => {
    site = await startPrivateSite(store);
    worker = await workerOrigin(store);
  });
  after(async () => {
    await worker?.close();
    await site?.close();
  });

  test('the Worker answers 404 no-store, whole, by range and for headers', async () => {
    const host = 'cat.localhost';
    for (const pathname of ASKED(site.sha)) {
      for (const read of READS) {
        const answer = await request(worker.port, pathname, { host, method: read.method, headers: read.headers });
        assertNotSent(answer, `worker ${read.method} ${JSON.stringify(read.headers)} ${pathname}`);
      }
    }
    const [live] = site.hosts;
    const page = await request(live.port, '/', { host: live.host });
    const [variant] = mediaUrlsIn(page.body.toString('utf8'));
    const delivered = await request(worker.port, variant, { host });
    assert.equal(delivered.status, 200, 'the Worker delivers the published variant');
    assert.ok(!delivered.body.includes(MARKER));
  });
});
