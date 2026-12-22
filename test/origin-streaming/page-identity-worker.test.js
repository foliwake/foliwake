// Page identity in the Docker origin and in the delivery Worker: the same handler, once without a response
// cache and once with the Worker's edge cache (cloudflare:workers and the runtime's caches stood in for).
// A full page sends the same X-Page-Id and Content-Language cold, warm and on 304; a closed page sends them
// only with a token, never on the 401.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { register } from 'node:module';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { routeCacheKey } from '@foliwake/origin/response-cache';
import { startOrigin } from '@foliwake/origin/server';

const STAND_IN = 'export const waitUntil = (promise) => { globalThis.backgroundWork.push(promise); };';
const RESOLVER = `export function resolve(specifier, context, next) {
  if (specifier !== 'cloudflare:workers') return next(specifier, context);
  return { url: 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(STAND_IN)}), shortCircuit: true };
}`;
register(`data:text/javascript,${encodeURIComponent(RESOLVER)}`);

globalThis.backgroundWork = [];
const stored = new Map();
globalThis.caches = {
  async open() {
    return {
      async put(url, response) {
        stored.set(url, { status: response.status, headers: response.headers, body: await response.arrayBuffer() });
      },
      async match(url) {
        const entry = stored.get(url);
        return entry && new Response(entry.body, { status: entry.status, headers: entry.headers });
      },
      async delete(url) {
        stored.delete(url);
      },
    };
  },
};

const { createEdgeCache } = await import('../../packages/worker-origin/src/edge-cache.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const objects = JSON.parse(readFileSync(path.join(here, '../origin-golden/store.json'), 'utf8'));
const IDENTITY = ['x-page-id', 'content-language'];
const TOKEN = { authorization: 'Bearer good' };
const BAD_TOKEN = { authorization: 'Bearer bad' };

function fixedStore() {
  return {
    async get(key) {
      const object = objects[key];
      if (!object) return { status: 'missing' };
      const body = Buffer.from(object.base64, 'base64');
      return { status: 'ok', body, token: `"${key}"`, contentType: object.contentType };
    },
  };
}

function request(port, pathname, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, headers, method }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

function identityOf(response) {
  return Object.fromEntries(IDENTITY.map((name) => [name, response.headers[name]]));
}

async function backgroundFinished() {
  await Promise.all(globalThis.backgroundWork.splice(0));
}

const servers = [];
async function listen(options) {
  const access = { verifyToken: async (token) => token === 'good' };
  const server = await startOrigin({ port: 0, log() {}, store: fixedStore(), channel: 'live', access, ...options });
  servers.push(server);
  return server.address().port;
}

let docker;
let worker;
before(async () => {
  docker = await listen({});
  worker = await listen({ responseCache: createEdgeCache('c.test'), streamLengthHeader: true });
});
after(() => Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve)))));

function assertNoIdentity(response, label) {
  for (const name of IDENTITY) assert.equal(response.headers[name], undefined, `${label}: ${name}`);
}

// What an engine before page identity stored: a fresh entry of the page without the two headers.
async function storeLegacyEntry(key, headers) {
  const legacy = { ...headers, 'X-Legacy-Entry': '1' };
  for (const name of ['X-Page-Id', 'Content-Language']) delete legacy[name];
  const entry = { status: 200, headers: legacy, body: Buffer.from('legacy'), closed: false, tags: [] };
  createEdgeCache('c.test').put(key, { ...entry, freshUntil: Date.now() + 60_000 });
  await backgroundFinished();
}

test('an entry stored with the format before page identity (v9) is never matched', async () => {
  stored.clear();
  const key = routeCacheKey('local', '/open');
  assert.match(key, /^v10\/route\//);
  const expected = await request(docker, '/open');
  await storeLegacyEntry(key.replace(/^v10\//, 'v9/'), { 'Content-Type': 'text/html; charset=utf-8' });
  const response = await request(worker, '/open');
  assert.equal(response.status, 200);
  assert.equal(response.headers['x-legacy-entry'], undefined);
  assert.equal(response.headers['x-cache'], undefined, 'a miss, read from the store');
  assert.deepEqual(identityOf(response), identityOf(expected));
});

test('an open page: the same identity from both, cold, from the edge cache and on 304', async () => {
  for (const pathname of ['/', '/open']) {
    const expected = await request(docker, pathname);
    assert.equal(expected.status, 200, pathname);
    assert.ok(expected.headers['x-page-id'], pathname);
    assert.equal(expected.headers['x-cache'], undefined, 'Docker without a response cache');
    const cold = await request(worker, pathname);
    await backgroundFinished();
    const warm = await request(worker, pathname);
    const notModified = await request(worker, pathname, { 'if-none-match': expected.headers.etag });
    assert.equal(warm.headers['x-cache'], 'HIT', `${pathname}: replayed from the edge cache`);
    assert.equal(notModified.status, 304, pathname);
    assert.equal(notModified.headers['x-cache'], 'HIT', `${pathname}: 304 from the edge cache`);
    for (const response of [cold, warm, notModified]) assert.deepEqual(identityOf(response), identityOf(expected));
    assert.equal(warm.headers.etag, expected.headers.etag, 'the identity changes no validator');
  }
});

test('a page without an authored language sends no Content-Language', async () => {
  const home = await request(docker, '/');
  assert.equal(home.headers['content-language'], undefined);
  stored.clear();
  const cold = await request(worker, '/');
  await backgroundFinished();
  assert.equal(cold.headers['x-cache'], undefined, 'a miss: this test warms its own entry');
  assert.equal(cold.headers['content-language'], undefined);
  const warm = await request(worker, '/');
  assert.equal(warm.headers['x-cache'], 'HIT');
  assert.equal(warm.headers['content-language'], undefined);
});

async function assertClosedRefusals(port, etag, label) {
  const refusals = [
    ['GET without a token', {}, 'GET'],
    ['HEAD without a token', {}, 'HEAD'],
    ['GET with a bad token', BAD_TOKEN, 'GET'],
    ['conditional without a token', { 'if-none-match': etag }, 'GET'],
    ['conditional with a bad token', { ...BAD_TOKEN, 'if-none-match': etag }, 'GET'],
  ];
  for (const [name, headers, method] of refusals) {
    const refused = await request(port, '/lessons/a', headers, method);
    assert.equal(refused.status, 401, `${label}, ${name}`);
    assertNoIdentity(refused, `${label}, ${name}`);
  }
}

function assertClosedIdentity(response, label) {
  assert.equal(response.headers['cache-control'], 'private, no-store', label);
  assert.equal(response.headers['cache-tag'], undefined, label);
  assert.equal(response.headers['x-robots-tag'], 'noindex', label);
  assert.deepEqual(identityOf(response), { 'x-page-id': 'lesson', 'content-language': 'ru' }, label);
}

test('a closed page: identity with a token, none on the 401, from both, after warming too', async () => {
  for (const port of [docker, worker]) {
    const label = port === worker ? 'worker' : 'docker';
    await assertClosedRefusals(port, '"none"', `${label} cold`);
    const opened = await request(port, '/lessons/a', TOKEN);
    await backgroundFinished();
    assert.equal(opened.status, 200, label);
    assertClosedIdentity(opened, `${label} cold`);
    const { etag } = opened.headers;
    const warm = [
      ['GET', await request(port, '/lessons/a', TOKEN), 200],
      ['HEAD', await request(port, '/lessons/a', TOKEN, 'HEAD'), 200],
      ['conditional', await request(port, '/lessons/a', { ...TOKEN, 'if-none-match': etag }), 304],
    ];
    for (const [name, response, status] of warm) {
      assert.equal(response.status, status, `${label} warm ${name}`);
      if (port === worker) assert.equal(response.headers['x-cache'], 'HIT', `${label} warm ${name}`);
      assertClosedIdentity(response, `${label} warm ${name}`);
    }
    await assertClosedRefusals(port, etag, `${label} warm`);
  }
});
