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

function request(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, headers }, (res) => {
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

test('an open page: the same identity from both, cold, warm and on 304', async () => {
  for (const pathname of ['/', '/open']) {
    const expected = await request(docker, pathname);
    assert.equal(expected.status, 200, pathname);
    assert.ok(expected.headers['x-page-id'], pathname);
    const cold = await request(worker, pathname);
    await backgroundFinished();
    const warm = await request(worker, pathname);
    const notModified = await request(worker, pathname, { 'if-none-match': expected.headers.etag });
    assert.equal(notModified.status, 304, pathname);
    for (const response of [cold, warm, notModified]) assert.deepEqual(identityOf(response), identityOf(expected));
    assert.equal(warm.headers.etag, expected.headers.etag, 'the identity changes no validator');
  }
  assert.ok(stored.size > 0, 'the Worker answered warm requests from its edge cache');
});

test('a page without an authored language sends no Content-Language', async () => {
  const home = await request(docker, '/');
  assert.equal(home.headers['content-language'], undefined);
  assert.equal((await request(worker, '/')).headers['content-language'], undefined);
});

test('a closed page: identity with a token, none on the 401, from both', async () => {
  for (const port of [docker, worker]) {
    const refused = await request(port, '/lessons/a');
    assert.equal(refused.status, 401);
    for (const name of IDENTITY) assert.equal(refused.headers[name], undefined, name);
    const opened = await request(port, '/lessons/a', TOKEN);
    await backgroundFinished();
    assert.equal(opened.status, 200);
    assert.equal(opened.headers['cache-control'], 'private, no-store');
    assert.equal(opened.headers['cache-tag'], undefined);
    assert.deepEqual(identityOf(opened), { 'x-page-id': 'lesson', 'content-language': 'ru' });
  }
});
