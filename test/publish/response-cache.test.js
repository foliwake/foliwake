// The live response cache: hits with no store read, expiry, purge tags, access on every hit, what is stored.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, test } from 'node:test';

import '../isolate-ledger.js';
import { FRESH_MS, mutableTag, pathTag } from '@foliwake/origin/response-cache';
import { startOrigin } from '@foliwake/origin/server';
import { compileGlob } from '@foliwake/release-formats/query';
import { StoreError } from '../../dist/store/errors.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, git, makeWorkspace, open, writeContent } from './helpers.js';

after(cleanupAll);

const page = (id, route, text = `Body of ${id}`) => `---\nid: ${id}\npath: ${route}\ntitle: ${id}\nlang: ru\n---\n\n# ${id}\n\n${text}\n`;
const QUERY = 'version: 1\nindices:\n  all:\n    include: ["/**"]\n    target: /all.json\n    properties: [title]\n';

function memoryCache() {
  const entries = new Map();
  return {
    entries,
    hits: 0,
    async match(key) {
      const hit = entries.get(key);
      if (hit) this.hits++;
      return hit ?? null;
    },
    put(key, response) {
      entries.set(key, response);
    },
  };
}

async function site(t, { access = 'version: 1\nallow: ["/open", "/all.json"]\n', control = async () => true, cacheFails = false, emergencyDeny = [] } = {}) {
  const ws = await makeWorkspace();
  await writeFile(path.join(ws, 'query.yaml'), QUERY);
  await writeFile(path.join(ws, 'access.yaml'), access);
  git(ws, 'add', 'query.yaml', 'access.yaml');
  commitCode(ws, 'rules');
  const store = createMemoryStore();
  const publisher = await open(ws, store, {});
  t.after(() => publisher.close());
  await publisher.init({});
  await writeContent(ws, 'open.md', page('open', '/open'));
  await writeContent(ws, 'closed.md', page('closed', '/closed'));
  await publisher.publish({ pages: ['open', 'closed'] });
  const cache = memoryCache();
  const reads = [];
  const state = { down: false };
  const server = await startOrigin({
    port: 0,
    log() {},
    store: {
      get(key, ...rest) {
        reads.push(key);
        if (state.down || state.refuse?.(key)) throw new StoreError('unavailable', 'store down');
        return store.get(key, ...rest);
      },
    },
    access: { verifyToken: control, emergencyDeny: emergencyDeny.map(compileGlob) },
    responseCache: cacheFails ? { match: async () => null, put() {} } : cache,
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { port: server.address().port, cache, reads, ws, publisher, state };
}

function get(port, pathname, { headers = {}, method = 'GET' } = {}) {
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
const AUTH = { headers: { Authorization: 'Bearer x' } };

test('a hit gives the same response, reads nothing from the store, and answers HEAD and 304', async (t) => {
  const { port, cache, reads } = await site(t);
  const first = await get(port, '/open');
  assert.equal(cache.entries.size, 1);
  reads.length = 0;
  const second = await get(port, '/open');
  assert.equal(cache.hits, 1);
  assert.deepEqual(reads, []);
  assert.equal(second.status, 200);
  assert.equal(second.text, first.text);
  assert.equal(second.headers.etag, first.headers.etag);
  assert.equal(second.headers['cache-control'], 'public, max-age=0, must-revalidate');
  const head = await get(port, '/open', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  const revalidated = await get(port, '/open', { headers: { 'If-None-Match': first.headers.etag } });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.text, '');
  assert.equal(revalidated.headers['content-length'], undefined);
});

test('after a publication an unpurged entry serves until its expiry, then the new release; purging gives it at once', async (t) => {
  const { port, cache, ws, publisher } = await site(t);
  await get(port, '/open');
  await writeContent(ws, 'open.md', page('open', '/open', 'New text'));
  await publisher.publish({ pages: ['open'] });
  assert.match((await get(port, '/open')).text, /Body of open/);
  const [key] = [...cache.entries.keys()];
  cache.entries.get(key).freshUntil = Date.now() - 1;
  assert.match((await get(port, '/open')).text, /New text/);
  assert.ok(cache.entries.get(key).freshUntil > Date.now(), 'the expired entry was replaced');
  await writeContent(ws, 'open.md', page('open', '/open', 'Newer text'));
  await publisher.publish({ pages: ['open'] });
  cache.entries.delete(key);
  assert.match((await get(port, '/open')).text, /Newer text/);
});

test('an entry expires counted from before its release was read, so a late write cannot extend it', async (t) => {
  const { port, cache } = await site(t);
  const before = Date.now();
  await get(port, '/open');
  const [entry] = [...cache.entries.values()];
  assert.ok(entry.freshUntil >= before + FRESH_MS);
  assert.ok(entry.freshUntil <= Date.now() + FRESH_MS);
  const lateWrite = { ...entry, body: Buffer.from('late old response'), freshUntil: before - 1 };
  cache.entries.set([...cache.entries.keys()][0], lateWrite);
  assert.doesNotMatch((await get(port, '/open')).text, /late old/);
});

test('entries carry purge tags: a page and its plain URL share one, /index.plain.html has both root paths', async (t) => {
  const { port, cache } = await site(t, { access: 'version: 1\nallow: ["/**"]\n' });
  await get(port, '/open');
  await get(port, '/open.plain.html');
  await get(port, '/index.plain.html');
  const tags = [...cache.entries.entries()].map(([key, entry]) => [key.split('/').slice(3).join('/'), entry.tags]);
  const of = (route) => tags.find(([key]) => key === route)[1];
  assert.ok(of('open').includes(pathTag('local', '/open')));
  assert.ok(of('open.plain.html').includes(pathTag('local', '/open')));
  assert.ok(of('open').includes(mutableTag('local')));
  assert.ok(of('index.plain.html').includes(pathTag('local', '/')));
  assert.ok(of('index.plain.html').includes(pathTag('local', '/index')));
});

test('a warm closed page still needs a token on every hit, reads nothing and stays private', async (t) => {
  let allowed = true;
  const { port, cache, reads } = await site(t, { control: async () => allowed });
  const res = await get(port, '/closed', AUTH);
  assert.equal(res.status, 200);
  assert.equal(res.headers['cache-control'], 'private, no-store');
  assert.equal([...cache.entries.values()][0].closed, true);
  reads.length = 0;
  const warm = await get(port, '/closed', AUTH);
  assert.deepEqual(reads, []);
  assert.equal(cache.hits, 1);
  assert.equal(warm.status, 200);
  assert.equal(warm.headers['cache-control'], 'private, no-store');
  assert.equal(warm.headers['cache-tag'], undefined);
  assert.equal((await get(port, '/closed')).status, 401);
  allowed = false;
  const refused = await get(port, '/closed', AUTH);
  assert.equal(refused.status, 401);
  assert.doesNotMatch(refused.text, /Body/);
  const conditional = await get(port, '/closed', { headers: { 'If-None-Match': res.headers.etag } });
  assert.equal(conditional.status, 401);
});

test('refusals and errors are not stored; index pages get their own entries; bad parameters none', async (t) => {
  const { port, cache } = await site(t);
  await get(port, '/closed');
  assert.equal(cache.entries.size, 0);
  const one = await get(port, '/all.json?limit=1', AUTH);
  const two = await get(port, '/all.json?limit=2', AUTH);
  assert.equal(one.status, 200);
  assert.notEqual(one.text, two.text);
  assert.equal(cache.entries.size, 2);
  assert.equal((await get(port, '/all.json?limit=-1', AUTH)).status, 400);
  assert.equal(cache.entries.size, 2);
});

test('an index entry is keyed by its effective parameters, whatever else the query string holds', async (t) => {
  const { port, cache } = await site(t);
  const plain = await get(port, '/all.json', AUTH);
  await get(port, '/all.json?x=?&limit=1', AUTH);
  const defaults = await get(port, '/all.json?x=', AUTH);
  assert.equal(defaults.text, plain.text);
  assert.equal(cache.entries.size, 2);
});

test('a hit is marked, and the mark is not stored', async (t) => {
  const { port, cache } = await site(t);
  assert.equal((await get(port, '/open')).headers['x-cache'], undefined);
  assert.equal((await get(port, '/open')).headers['x-cache'], 'HIT');
  assert.equal([...cache.entries.values()][0].headers['X-Cache'], undefined);
});

test('a public 404 is stored for its release; a query string does not split or poison page entries', async (t) => {
  const { port, cache } = await site(t, { access: 'version: 1\nallow: ["/**"]\n' });
  assert.equal((await get(port, '/missing')).status, 404);
  assert.equal(cache.entries.size, 1);
  assert.equal((await get(port, '/missing')).status, 404);
  assert.equal(cache.hits, 1);
  await get(port, '/open?x=1');
  await get(port, '/open?x=2');
  assert.equal(cache.entries.size, 2);
});

test('assets are cached by address, and a code release file that is not eligible is never stored', async (t) => {
  const { port, cache, reads } = await site(t);
  const { text } = await get(port, '/open');
  const css = /\/code\/cd_[0-9a-f]+\/[^"]+\.css/.exec(text)[0];
  const first = await get(port, css);
  assert.equal(first.status, 200);
  reads.length = 0;
  const second = await get(port, css);
  assert.equal(second.text, first.text);
  assert.deepEqual(reads, []);
  const before = cache.entries.size;
  assert.equal((await get(port, `/code/cd_${'0'.repeat(64)}/styles/styles.css`)).status, 404);
  assert.equal(cache.entries.size, before);
});

test('during a store outage fresh entries keep working; a miss answers an uncacheable 503', async (t) => {
  const { port, state, cache } = await site(t);
  await get(port, '/open');
  await get(port, '/closed', AUTH);
  state.down = true;
  assert.equal((await get(port, '/open')).status, 200);
  assert.equal((await get(port, '/closed', AUTH)).status, 200);
  assert.equal((await get(port, '/closed')).status, 401);
  const before = cache.entries.size;
  const miss = await get(port, '/open.plain.html');
  assert.equal(miss.status, 503);
  assert.match(miss.headers['cache-control'], /no-store/);
  assert.equal(cache.entries.size, before);
});

test('an emergency deny answers before any cache lookup', async (t) => {
  const { port } = await site(t, { emergencyDeny: ['/open'] });
  assert.equal((await get(port, '/open')).status, 403);
});

test('an entry a publication overtook is removed after the write; a current one stays; a failed check removes it', async (t) => {
  const { port, cache, ws, publisher, state } = await site(t);
  const checks = [];
  cache.put = (key, response, stillCurrent) => {
    cache.entries.set(key, response);
    if (stillCurrent) checks.push({ key, stillCurrent });
  };
  await get(port, '/open');
  assert.equal(await checks[0].stillCurrent(), true);
  assert.equal(await checks.at(-1).stillCurrent(), true);

  await get(port, '/closed', AUTH);
  await writeContent(ws, 'open.md', page('open', '/open', 'New text'));
  await publisher.publish({ pages: ['open'] });
  assert.equal(await checks.at(-1).stillCurrent(), false, 'the pointer moved after this fill read it');

  state.down = true;
  await assert.rejects(checks.at(-1).stillCurrent());
});

test('assets have no such check: they never go stale', async (t) => {
  const { port, cache } = await site(t);
  const checks = [];
  const { text } = await get(port, '/open');
  cache.put = (key, response, stillCurrent) => checks.push(stillCurrent);
  await get(port, /\/code\/cd_[0-9a-f]+\/[^"]+\.css/.exec(text)[0]);
  assert.deepEqual(checks, [undefined]);
});

test('an emergency deny covers an index that lists the page, warm or not, and the sitemap', async (t) => {
  const { port, cache } = await site(t, { access: 'version: 1\nallow: ["/**"]\n', emergencyDeny: ['/open'] });
  assert.equal((await get(port, '/all.json')).status, 403);
  assert.equal((await get(port, '/sitemap.xml')).status, 403);
  assert.equal(cache.entries.size, 0);
  const other = await site(t, { access: 'version: 1\nallow: ["/**"]\n', emergencyDeny: ['/not-listed'] });
  assert.equal((await get(other.port, '/all.json')).status, 200);
  assert.equal(other.cache.hits, 0);
  assert.equal(other.cache.entries.size, 0, 'an index is not stored while a restriction stands');
});

test('an entry that is malformed or expires during its lookup is not served as open', async (t) => {
  const { port, cache } = await site(t);
  await get(port, '/closed', AUTH);
  const [key] = [...cache.entries.keys()];
  delete cache.entries.get(key).closed;
  assert.equal((await get(port, '/closed')).status, 401, 'no closed flag means closed');

  const late = await site(t);
  await get(late.port, '/open');
  const [lateKey] = [...late.cache.entries.keys()];
  const entry = late.cache.entries.get(lateKey);
  entry.freshUntil = Date.now() + 60;
  entry.body = Buffer.from('expired body');
  const match = late.cache.match.bind(late.cache);
  late.cache.match = async (k) => {
    const hit = await match(k);
    await new Promise((resolve) => setTimeout(resolve, 100));
    return hit;
  };
  assert.doesNotMatch((await get(late.port, '/open')).text, /expired body/);
});

test('an index whose rows cannot be read answers 401 without a token, and 403 under a restriction', async (t) => {
  const { port, state } = await site(t, { access: 'version: 1\nallow: ["/**"]\n' });
  state.refuse = (key) => key.startsWith('indexes/');
  assert.equal((await get(port, '/all.json')).status, 401);
  const restricted = await site(t, { access: 'version: 1\nallow: ["/**"]\n', emergencyDeny: ['/not-listed'] });
  restricted.state.refuse = (key) => key.startsWith('indexes/');
  assert.equal((await get(restricted.port, '/all.json')).status, 403);
});

test('a cache that finds nothing costs nothing but speed', async (t) => {
  const { port } = await site(t, { cacheFails: true });
  assert.equal((await get(port, '/open')).status, 200);
});
