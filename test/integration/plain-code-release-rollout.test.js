// plain/2 rollout on caches filled by a plain/1 engine (contract §3.4.4 "Rolling out plain/2"): a
// deployment with no publication must not keep serving bodies without X-Code-Release.
// - Worker edge cache: the cache format is part of every key, so plain/1 entries are never matched.
// - Varnish (real 9.0.4 container, foliwake-test-varnish-*): objects outlive a deploy, so the
//   deployment sends one all-HTML ban per site once no plain/1 origin is left.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { FRESH_MS, routeCacheKey } from '@foliwake/origin/response-cache';
import { createPublisher } from '../../dist/publish/index.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { startVarnish } from '../helpers/varnish.js';
import { createWorkspace } from './helpers.js';

const CODE_RELEASE = /^cd_[0-9a-f]{64}$/;
const PLAIN_1_ETAG = `"p1-${'ab'.repeat(32)}"`;
const done = (result) => assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));

function request(port, pathname, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

// What a plain/1 engine answered: no X-Code-Release, a "p1-" ETag. `upgraded` switches to pass-through.
function startEngineStandIn(originPort) {
  const state = { upgraded: false };
  const server = http.createServer((req, res) => {
    const upstream = http.request({ host: '127.0.0.1', port: originPort, path: req.url, method: req.method, headers: req.headers }, async (up) => {
      const chunks = [];
      for await (const chunk of up) chunks.push(chunk);
      const headers = { ...up.headers };
      if (!state.upgraded && req.url.endsWith('.plain.html') && headers.etag) {
        delete headers['x-code-release'];
        headers.etag = PLAIN_1_ETAG;
      }
      res.writeHead(up.statusCode, headers);
      res.end(Buffer.concat(chunks));
    });
    upstream.on('error', () => res.writeHead(502).end());
    req.pipe(upstream);
  });
  return new Promise((resolve) => server.listen(0, '0.0.0.0', () => resolve({
    port: server.address().port,
    upgrade: () => { state.upgraded = true; },
    close: () => new Promise((r) => server.close(r)),
  })));
}

describe('plain/2 rollout without a publication', () => {
  let workspace;
  let store;
  let publisher;

  before(async () => {
    workspace = await createWorkspace();
    store = createMemoryStore();
    publisher = await createPublisher({ store, dbPath: path.join(workspace.cwd, '.foliwake', 'publisher.sqlite'), cwd: workspace.cwd, site: 'test', settleDelayMs: 5 });
    done(await publisher.init({ requestedBy: 'test' }));
    done(await publisher.publish({ pages: ['home', 'questions', 'help'], requestedBy: 'test' }));
  });

  after(async () => {
    publisher?.close();
    await workspace?.remove();
  });

  test('Worker edge cache: a fresh plain/1 entry stored by the previous engine is not served', async () => {
    const entries = new Map();
    const responseCache = { match: async (key) => entries.get(key) ?? null, put: (key, entry) => entries.set(key, entry) };
    // The key the previous engine (cache format v4) used, with what it stored.
    const oldKey = routeCacheKey('test', '/questions.plain.html').replace(/^v\d+\//, 'v4/');
    assert.notEqual(oldKey, routeCacheKey('test', '/questions.plain.html'), 'plain/2 raised the cache format');
    const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=0', ETag: PLAIN_1_ETAG, 'Content-Length': 3 };
    entries.set(oldKey, { status: 200, headers, body: Buffer.from('old'), freshUntil: Date.now() + FRESH_MS, closed: false, tags: [] });
    const server = await startOrigin({ store, site: 'test', channel: 'live', responseCache, port: 0, log() {} });
    const { port } = server.address();
    try {
      for (const conditional of [{}, { 'if-none-match': PLAIN_1_ETAG }]) {
        const res = await request(port, '/questions.plain.html', { headers: conditional });
        assert.equal(res.status, 200, JSON.stringify(conditional));
        assert.notEqual(res.text, 'old');
        assert.match(res.headers['x-code-release'], CODE_RELEASE);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('Varnish: plain/1 objects outlive the deploy; one all-HTML ban after it completes the rollout', async () => {
    const server = await startOrigin({ store, site: 'test', channel: 'live', port: 0, log() {} });
    const engine = await startEngineStandIn(server.address().port);
    const varnish = await startVarnish({ backendPort: engine.port });
    const port = Number(new URL(varnish.endpoint).port);
    try {
      await varnish.waitForProbe();
      await request(port, '/help.plain.html');
      const old = await request(port, '/help.plain.html');
      assert.equal(old.headers['x-cache'], 'HIT');
      assert.equal(old.headers['x-code-release'], undefined, 'stored by the plain/1 engine');

      engine.upgrade(); // the new engine is deployed; nothing is published
      const stale = await request(port, '/help.plain.html');
      assert.equal(stale.headers['x-cache'], 'HIT');
      assert.equal(stale.headers['x-code-release'], undefined, 'without the ban the cache keeps the plain/1 object');

      const ban = await request(port, '/', { method: 'BAN', headers: { 'X-Purge-Token': varnish.token, 'X-Ban-All-Html': '1' } });
      assert.equal(ban.status, 200);
      const fresh = await request(port, '/help.plain.html');
      assert.equal(fresh.headers['x-cache'], 'MISS');
      assert.match(fresh.headers['x-code-release'], CODE_RELEASE);
      const hit = await request(port, '/help.plain.html');
      assert.equal(hit.headers['x-cache'], 'HIT');
      assert.equal(hit.headers['x-code-release'], fresh.headers['x-code-release']);
    } finally {
      await varnish.remove();
      await engine.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
