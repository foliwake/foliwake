// The views that hold a whole stored file in memory, the history viewer and the integration's review, refuse an
// indexed file that delivery sends in parts only, by its size, before they read it (src/files/side-view.ts), and every
// file that is only downloaded (download-only-responders.test.js). The history's availability check hashes both as they
// stream.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import { isSentInPartsOnly, viewRefusal } from '../../dist/files/side-view.js';
import { HistoryService } from '../../dist/history/origin.js';
import { startIntegrationServer } from '../../dist/integration/server.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { PUBLISHED } from '../helpers/download-site.js';
import { rangesOnlyFiles, request } from '../helpers/ranges-only-site.js';
import { LIVE_HOST, SITE, buildHistoryFixture } from '../history/fixture.js';
import { cleanupAll } from '../publish/helpers.js';

const T = { timeout: 120_000 };
const { large, small, audio } = rangesOnlyFiles();
const download = PUBLISHED.html;
const REFUSAL = 'This file is too large to open here; the site sends it in parts only.\n';

after(cleanupAll);

function assertRefused(response) {
  assert.equal(response.status, 403);
  assert.equal(response.body.toString(), REFUSAL);
  assert.match(response.headers['cache-control'], /no-store/);
}

/** `store`, with its reads of indexed files and downloads recorded. */
function watched(store) {
  const reads = [];
  const noted = (op, read) => (key, options) => {
    if (/\.(fwix|fwdl)$/.test(key)) reads.push(`${op} ${key}`);
    return read(key, options);
  };
  return {
    reads,
    store: {
      ...store,
      get: noted('get', store.get),
      head: noted('head', store.head),
      getStream: noted('getStream', store.getStream),
    },
  };
}

test('a store that cannot tell a size: an indexed file is not shown, others cost no question', async () => {
  assert.equal(await isSentInPartsOnly({}, small.key), true);
  assert.equal(await isSentInPartsOnly({}, audio.key), false);
  assert.match(await viewRefusal({}, download.key), /is a download/, 'a download is refused by its name alone');
  assert.match(await viewRefusal({}, `media/${'a'.repeat(64)}.mp4`), /is a video/, 'and so is a video');
  assert.equal(await viewRefusal({}, audio.key), null);
});

describe('the review route', () => {
  const AUTH = { Authorization: `Basic ${Buffer.from('reviewer:test-password').toString('base64')}` };
  let server;
  let port;
  let seen;

  before(async () => {
    const memory = createMemoryStore();
    for (const { key, bytes } of [large, small, audio]) await memory.putCreateOnly(key, bytes);
    seen = watched(memory);
    const listed = new Set([large.key, small.key, audio.key]);
    const runtime = {
      config: { id: 'c1', drupalOrigin: 'http://drupal.example.com' },
      engine: { store: seen.store },
      store: { targetHasMedia: (_connection, key) => listed.has(key) },
      secrets: { reviewUser: 'reviewer', reviewPassword: 'test-password' },
      isActive: () => true,
    };
    server = startIntegrationServer({ runtimes: new Map([['c1', runtime]]), worker: {}, log() {} });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });
  after(() => server?.close());

  test('refuses the large file, whole or by range, and reads none of it', T, async () => {
    for (const headers of [AUTH, { ...AUTH, Range: 'bytes=0-9' }]) {
      assertRefused(await request(port, large.path, { headers }));
    }
    assert.deepEqual(seen.reads, Array(2).fill(`head ${large.key}`));
    assert.equal((await request(port, large.path)).status, 401);
  });

  test('sends a file of 8 MiB and a large file of another kind', T, async () => {
    for (const file of [small, audio]) {
      const response = await request(port, file.path, { headers: AUTH });
      assert.equal(response.status, 200);
      assert.ok(response.body.equals(file.bytes));
    }
  });
});

describe('the history viewer', () => {
  let memory;
  let fx;
  let seen;
  let service;
  let server;

  /** The version R1 with the large and the small file in its home page's media. */
  async function listFiles() {
    const read = async (key) => JSON.parse((await memory.get(key)).body.toString());
    const { content_release: content } = await read(`site-releases/${fx.releases.R1}.json`);
    const key = `content-releases/${content}.json`;
    const record = await read(key);
    record.entries['/'].media.push(large.key, small.key, download.key);
    const { get } = seen.store;
    const edited = { status: 'ok', body: Buffer.from(JSON.stringify(record)), token: '"edited"', contentType: null };
    seen.store.get = (asked) => (asked === key ? Promise.resolve(edited) : get(asked));
  }

  before(async () => {
    memory = createMemoryStore();
    fx = await buildHistoryFixture(memory);
    for (const { key, bytes } of [large, small, download]) await memory.putCreateOnly(key, bytes);
    seen = watched(memory);
    await listFiles();
    const site = { id: SITE, store: seen.store, liveHosts: [LIVE_HOST], dbPath: fx.dbPath };
    service = new HistoryService({ sites: [site], adminAlive: () => true, log() {} });
    server = await service.listen({ port: 0 });
  }, T);
  after(() => {
    server?.close();
    fx?.publisher.close();
  });

  async function visitor() {
    const opened = await service.open({ site: SITE, release: fx.releases.R1, adminSession: 'a', timeZone: 'UTC' });
    const { host, pathname, search } = new URL(opened.url);
    const entered = await request(service.port, `${pathname}${search}`, { host });
    const cookie = entered.headers['set-cookie'][0].split(';')[0];
    return (file, headers = {}) => request(service.port, file.path, { host, headers: { cookie, ...headers } });
  }

  test('refuses the large file and reads none of it; sends one of 8 MiB', T, async () => {
    const get = await visitor();
    seen.reads.length = 0;
    assertRefused(await get(large));
    assertRefused(await get(large, { Range: 'bytes=0-9' }));
    assert.deepEqual(seen.reads, Array(2).fill(`head ${large.key}`));
    const whole = await get(small);
    assert.equal(whole.status, 200);
    assert.ok(whole.body.equals(small.bytes));
  });

  test(
    'the availability check streams the large file and a download, and tells a damaged or missing one',
    T,
    async () => {
      const check = async () => (await service.availability(SITE, fx.releases.R1)).problems;
      seen.reads.length = 0;
      assert.deepEqual(await check(), []);
      assert.deepEqual(
        seen.reads.filter((read) => read.endsWith(large.key)),
        [`head ${large.key}`, `getStream ${large.key}`],
      );
      assert.deepEqual(
        seen.reads.filter((read) => read.endsWith(download.key)),
        [`getStream ${download.key}`],
      );
      const { getStream, head } = seen.store;
      const damaged = Buffer.from(large.bytes);
      damaged[large.size - 1] ^= 1;
      const other = createMemoryStore();
      await other.putCreateOnly(large.key, damaged);
      seen.store.getStream = (key) => (key === large.key ? other : memory).getStream(key);
      assert.deepEqual(await check(), [{ object: large.key, problem: 'corrupt' }]);
      seen.store.head = (key) => (key === large.key ? Promise.resolve({ status: 'missing' }) : head(key));
      const { get } = seen.store;
      seen.store.get = (key) => (key === large.key ? Promise.resolve({ status: 'missing' }) : get(key));
      assert.deepEqual(await check(), [{ object: large.key, problem: 'missing' }]);
      Object.assign(seen.store, { getStream, head, get });
    },
  );
});
