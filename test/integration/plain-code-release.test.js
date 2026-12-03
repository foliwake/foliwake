// plain/2 (docs/contracts/releases-delivery.md §3.4.4): every 200 and 304 of a `<page>.plain.html`
// names the code release the body is released with (`X-Code-Release`, part of the ETag): live and the
// plain preview host the site release's code, a branch host the branch's selected code. Memory store,
// real publisher, real origin; the Worker origin's path (read broker + edge response cache) too.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { branchLabel, createBranchManager } from '../../dist/branches/index.js';
import { readGrants, startOrigin } from '@foliwake/origin/server';
import { createReadBroker } from '@foliwake/origin/read-broker';
import { createPublisher } from '../../dist/publish/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { createWorkspace } from './helpers.js';

const TOKEN = 'preview-token-for-plain-code-release-0123456789';
const AUTH = { authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };
const CODE_RELEASE = /^cd_[0-9a-f]{64}$/;
const REV = (n) => `git:${String(n).repeat(40).slice(0, 40)}`;
const done = (result) => assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));

function request(port, pathname, { method = 'GET', host = `127.0.0.1:${port}`, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { host, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function listen(store, options) {
  const server = await startOrigin({ store, site: 'test', port: 0, log() {}, ...options });
  return { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function codeOf(store, channel) {
  const read = async (key) => JSON.parse((await store.get(key)).body.toString('utf8'));
  const ref = await read(`refs/${channel}.json`);
  const prefix = channel === 'preview' ? 'preview/' : '';
  return { ref, code: (await read(`${prefix}site-releases/${ref.site_release}.json`)).code_release };
}

// 200, HEAD and the 304 of its own ETag all name `code`; the cache headers are those of plain/1.
async function assertNamesCode(send, url, code, options = {}) {
  const res = await send(url, options);
  assert.equal(res.status, 200, url);
  assert.match(res.headers['x-code-release'], CODE_RELEASE);
  assert.equal(res.headers['x-code-release'], code, url);
  assert.equal(res.headers['access-control-allow-origin'], undefined, 'no CORS');
  const head = await send(url, { ...options, method: 'HEAD' });
  assert.equal(head.headers['x-code-release'], code);
  assert.equal(head.headers.etag, res.headers.etag);
  for (const method of ['GET', 'HEAD']) {
    const headers = { ...options.headers, 'if-none-match': res.headers.etag };
    const again = await send(url, { ...options, method, headers });
    assert.equal(again.status, 304, `${method} ${url}`);
    assert.equal(again.headers['x-code-release'], code);
  }
  return res;
}

describe('plain/2: X-Code-Release on plain URLs', () => {
  let workspace;
  let store;
  let publisher;
  let branches;
  let live;
  let preview;
  const get = (pathname, options) => request(live.port, pathname, options);
  const pget = (pathname, options = {}) => request(preview.port, pathname, { ...options, headers: { ...AUTH, ...options.headers } });

  async function newCode(marker) {
    await workspace.write('styles/styles.css', `${await workspace.read('styles/styles.css')}\n/* ${marker} */\n`);
    await workspace.commit(marker);
    const prepared = await publisher.prepareCode({ requestedBy: 'test' });
    assert.equal(prepared.state, 'done', JSON.stringify(prepared));
    return prepared.codeRelease;
  }

  before(async () => {
    workspace = await createWorkspace();
    store = createMemoryStore();
    const dbPath = path.join(workspace.cwd, '.foliwake', 'publisher.sqlite');
    publisher = await createPublisher({ store, dbPath, cwd: workspace.cwd, site: 'test', settleDelayMs: 5 });
    branches = await createBranchManager({ store, dbPath, defaultBranch: 'main' });
    done(await publisher.init({ requestedBy: 'test' }));
    done(await publisher.publish({ pages: ['home', 'questions', 'help'], requestedBy: 'test' }));
    done(await publisher.preview({ requestedBy: 'test' }));
    live = await listen(store, { channel: 'live' });
    preview = await listen(store, { channel: 'preview', authToken: TOKEN, defaultBranch: 'main' });
  });

  after(async () => {
    publisher?.close();
    branches?.close();
    await live?.close();
    await preview?.close();
    await workspace?.remove();
  });

  test('live: 200, HEAD and 304 name the live code release; cache headers unchanged', async () => {
    const { code } = await codeOf(store, 'live');
    for (const url of ['/questions.plain.html', '/index.plain.html']) {
      const res = await assertNamesCode(get, url, code);
      assert.equal(res.headers['cache-control'], 'public, max-age=0');
      assert.equal(res.headers['cdn-cache-control'], 'max-age=300, stale-if-error=86400');
    }
    assert.equal((await get('/nope.plain.html')).status, 404);
  });

  test('preview: the plain host names the preview release code', async () => {
    const { code } = await codeOf(store, 'preview');
    const res = await assertNamesCode(pget, '/questions.plain.html', code);
    assert.equal(res.headers['cache-control'], 'no-store, private');
  });

  test('branch host: the branch selected code is named, read from its selection, and is part of the ETag', async () => {
    const pinned = (await codeOf(store, 'preview')).code;
    const branchCode = await newCode('branch code');
    assert.notEqual(branchCode, pinned);
    done(await branches.select({ branch: 'feature/cd', codeRelease: branchCode, sourceRevision: REV(1), requestedBy: 'test' }));
    // A new listener, so that no earlier request warmed what it reads.
    const fresh = await listen(store, { channel: 'preview', authToken: TOKEN, defaultBranch: 'main' });
    try {
      const host = `${branchLabel('feature/cd')}.localhost:${fresh.port}`;
      const send = (url, options = {}) => request(fresh.port, url, { ...options, host, headers: { ...AUTH, ...options.headers } });
      const mark = store.log.length;
      const res = await assertNamesCode(send, '/questions.plain.html', branchCode);
      const reads = store.log.slice(mark).map(([, key]) => key);
      assert.ok(reads.some((key) => key.includes('/selections/')), reads.join(', '));
      assert.ok(reads.includes(`code-releases/${branchCode}.json`), 'the named code is the one checked');
      assert.ok(!reads.includes(`code-releases/${pinned}.json`), reads.join(', '));
      assert.equal(res.headers['x-preview-branch'], 'feature/cd');
      assert.equal(res.headers['x-preview-release'], undefined);
      const plain = await request(fresh.port, '/questions.plain.html', { headers: AUTH });
      assert.equal(plain.headers['x-code-release'], pinned);
      assert.deepEqual(res.bytes, plain.bytes, 'same body');
      assert.notEqual(res.headers.etag, plain.headers.etag, 'other code, other ETag');
      const crossed = await send('/questions.plain.html', { headers: { 'if-none-match': plain.headers.etag } });
      assert.equal(crossed.status, 200, "the plain host's ETag does not validate the branch body");

      const nextCode = await newCode('branch code 2');
      done(await branches.select({ branch: 'feature/cd', codeRelease: nextCode, sourceRevision: REV(2), requestedBy: 'test' }));
      const moved = await send('/questions.plain.html', { headers: { 'if-none-match': res.headers.etag } });
      assert.equal(moved.status, 200, 'a new selection invalidates the ETag');
      assert.equal(moved.headers['x-code-release'], nextCode);
    } finally {
      await fresh.close();
    }
  });

  test('a code-only release and its rollback: the header and the ETag follow the release', async () => {
    const before = await get('/questions.plain.html');
    const { ref: earlier, code: earlierCode } = await codeOf(store, 'live');
    const promoted = await newCode('code B');
    done(await publisher.promoteCode({ codeRelease: promoted, requestedBy: 'test' }));
    const after = await get('/questions.plain.html', { headers: { 'if-none-match': before.headers.etag } });
    assert.equal(after.status, 200, 'the old ETag no longer validates');
    assert.equal(after.headers['x-code-release'], promoted);
    assert.notEqual(after.headers.etag, before.headers.etag);
    assert.deepEqual(after.bytes, before.bytes);

    done(await publisher.rollback({ to: earlier.site_release, requestedBy: 'test' }));
    const back = await get('/questions.plain.html', { headers: { 'if-none-match': after.headers.etag } });
    assert.equal(back.status, 200);
    assert.equal(back.headers['x-code-release'], earlierCode);
    assert.equal(back.headers.etag, before.headers.etag);
  });

  test('Worker origin parity: through the read broker and a response cache, cold and warm', async () => {
    const entries = new Map();
    const responseCache = { match: async (key) => entries.get(key) ?? null, put: (key, entry) => entries.set(key, entry) };
    // As the Worker runs: access checked, every read through the broker (no access.yaml: all closed).
    const verifyToken = async (token, { path: route }) => token === `good:${route}`;
    const broker = createReadBroker({ store, site: 'test', verifyToken });
    const viaBroker = { get: (key) => broker.read(key, readGrants.getStore() ?? null) };
    const worker = await listen(viaBroker, { channel: 'live', access: { verifyToken }, responseCache });
    try {
      const { code } = await codeOf(store, 'live');
      const send = (url, options = {}) => request(worker.port, url, { ...options, headers: { authorization: `Bearer good:${url}`, ...options.headers } });
      assert.equal((await request(worker.port, '/questions.plain.html')).status, 401, 'closed without a token');
      const cold = await assertNamesCode(send, '/questions.plain.html', code);
      const warm = await send('/questions.plain.html');
      assert.equal(warm.status, 200);
      assert.equal(warm.headers['x-cache'], 'HIT');
      assert.equal(warm.headers['x-code-release'], code);
      assert.equal(warm.headers.etag, cold.headers.etag);
      assert.equal(cold.headers.etag, (await get('/questions.plain.html')).headers.etag, 'same ETag as the Node origin');
    } finally {
      await worker.close();
    }
  });
});
