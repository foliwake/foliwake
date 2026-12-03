// Query index serving: the EDS sheet wire
// format, pagination bounds, headers, RFC 9110 conditionals, HEAD, 404/503
// policies, legacy releases, author preview and branch hosts, two sites.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, test } from 'node:test';

import { ifNoneMatchMatches, sheetBytes, sheetEtag, sheetParams } from '@foliwake/origin/indexes';
import { startOrigin, startSitesOrigin } from '@foliwake/origin/server';
import { indexKey } from '../../dist/publish/indexes.js';
import { StoreError } from '../../dist/store/errors.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, git, live, makeWorkspace, open, readJson, writeContent } from './helpers.js';

after(cleanupAll);

const QUERY = `version: 1
indices:
  default:
    include: ["/**"]
    target: /query-index.json
    properties: [title, description, lang]
  lessons:
    include: ["/lessons/**"]
    target: /lessons/query-index.json
    properties: [title]
`;

const TOKEN = 'preview-token-0123456789abcdef0123456789';
const AUTH = { Authorization: `Basic ${Buffer.from(`preview:${TOKEN}`).toString('base64')}` };

const lessonPage = (id, title) => `---
id: ${id}
path: /lessons/${id}
title: ${title}
lang: ru
---

# ${title}
`;

function request(port, pathname, { host, headers = {}, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { ...(host === undefined ? {} : { host }), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function querySite({ store = createMemoryStore(), query = QUERY, site = 'local', dbName } = {}) {
  const ws = await makeWorkspace();
  if (query !== null) {
    await writeFile(path.join(ws, 'query.yaml'), query);
    git(ws, 'add', 'query.yaml');
    commitCode(ws, 'query config');
  }
  const publisher = await open(ws, store, { site, ...(dbName ? { dbPath: path.join(ws, '.foliwake', dbName) } : {}) });
  return { ws, store, publisher };
}

async function listen(t, options) {
  const server = await startOrigin({ port: 0, log() {}, ...options });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server.address().port;
}

test('wire helpers: parameter syntax, representation ETags, If-None-Match lists and weak comparison', () => {
  assert.deepEqual(sheetParams(''), { offset: 0, limit: 1000 });
  assert.deepEqual(sheetParams('offset=5&limit=2&sheet=x'), { offset: 5, limit: 2 });
  assert.deepEqual(sheetParams('offset=000000007'), { offset: 7, limit: 1000 });
  assert.deepEqual(sheetParams('limit=1000'), { offset: 0, limit: 1000 });
  assert.deepEqual(sheetParams('limit=00001'), { offset: 0, limit: 1 }, 'zero padding is decimal');
  assert.deepEqual(sheetParams('limit=000001000'), { offset: 0, limit: 1000 });
  for (const bad of ['offset=-1', 'offset=+1', 'offset=1.5', 'offset=1e3', 'offset=', 'offset=1234567890', 'offset=0x1', 'offset=%2B1', 'offset= 1', 'limit=0', 'limit=1001', 'limit=0000001001', 'limit=00000', 'limit=-5', 'limit=1.0', 'limit=', 'limit=+10', 'offset=1&offset=1', 'limit=1&limit=2']) {
    assert.ok(sheetParams(bad).problem, bad);
  }
  const a = sheetEtag('sha256:aa', 0, 1000);
  assert.match(a, /^"q1-[0-9a-f]{64}"$/);
  assert.notEqual(a, sheetEtag('sha256:aa', 0, 999));
  assert.notEqual(a, sheetEtag('sha256:aa', 1, 1000));
  assert.notEqual(a, sheetEtag('sha256:bb', 0, 1000));
  assert.equal(a, sheetEtag('sha256:aa', 0, 1000));
  assert.ok(ifNoneMatchMatches('*', a));
  assert.ok(ifNoneMatchMatches(a, a));
  assert.ok(ifNoneMatchMatches(`W/${a}`, a), 'weak comparison');
  assert.ok(ifNoneMatchMatches(`"x", ${a}`, a));
  assert.ok(ifNoneMatchMatches(`"x",,${a} ,`, a), 'empty list elements');
  assert.ok(!ifNoneMatchMatches('"x", "y"', a));
  assert.ok(!ifNoneMatchMatches(a.slice(1, -1), a), 'unquoted is malformed');
  assert.ok(!ifNoneMatchMatches(undefined, a));
  const index = { schema: 'foliwake-index/1', extractor: 1, columns: ['path', 'title'], rows: [['/a', 'A'], ['/b', 'B'], ['/c', 'C']] };
  assert.equal(sheetBytes(index, 1, 1).toString(), '{"total":3,"offset":1,"limit":1,"columns":["path","title"],"data":[{"path":"/b","title":"B"}],":type":"sheet"}');
  assert.equal(sheetBytes(index, 5, 10).toString(), '{"total":3,"offset":5,"limit":0,"columns":["path","title"],"data":[],":type":"sheet"}');
});

test('live: sheet format, pagination, headers, X-Index-Digest stable across pages and changed across commits', async (t) => {
  const { ws, store, publisher } = await querySite();
  t.after(() => publisher.close());
  await publisher.init({});
  for (const id of ['a', 'b', 'c']) await writeContent(ws, `${id}.md`, lessonPage(id, `Урок ${id}`));
  await publisher.publish({ pages: ['a', 'b', 'c', 'help'] });
  const port = await listen(t, { store, site: 'demo', channel: 'live' });

  const res = await request(port, '/lessons/query-index.json');
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(res.headers['cache-control'], 'public, max-age=0');
  assert.equal(res.headers['cdn-cache-control'], 'max-age=300, stale-if-error=86400');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.match(res.headers['cache-tag'], /^fw:demo:mutable,fw:demo:p:[0-9a-f]{40},fw:demo:index:\/lessons\/query-index\.json$/);
  assert.equal(res.headers['x-site-generation'], '2');
  const { sr } = await live(store);
  assert.equal(res.headers['x-index-digest'], sr.indexes['/lessons/query-index.json'].digest);
  assert.equal(res.headers['etag'], sheetEtag(sr.indexes['/lessons/query-index.json'].digest, 0, 1000));
  assert.equal(Number(res.headers['content-length']), Buffer.byteLength(res.text));
  assert.deepEqual(res.json(), {
    total: 3,
    offset: 0,
    limit: 3,
    columns: ['path', 'title'],
    data: [
      { path: '/lessons/a', title: 'Урок a' },
      { path: '/lessons/b', title: 'Урок b' },
      { path: '/lessons/c', title: 'Урок c' },
    ],
    ':type': 'sheet',
  });
  const all = await request(port, '/query-index.json');
  assert.deepEqual(all.json().columns, ['path', 'title', 'description', 'lang']);
  assert.deepEqual(all.json().data.find((row) => row.path === '/help'), { path: '/help', title: 'Help', description: '', lang: 'en' });
  assert.deepEqual(Object.keys(all.json().data[0]), ['path', 'title', 'description', 'lang'], 'key order is the column order');

  // Pages: same X-Index-Digest, different ETags; past the end is empty.
  const p1 = await request(port, '/lessons/query-index.json?offset=0&limit=2');
  const p2 = await request(port, '/lessons/query-index.json?offset=2&limit=2');
  const past = await request(port, '/lessons/query-index.json?offset=9&limit=2');
  assert.deepEqual(p1.json().data.map((r) => r.path), ['/lessons/a', '/lessons/b']);
  assert.deepEqual([p1.json().limit, p1.json().total], [2, 3]);
  assert.deepEqual(p2.json().data.map((r) => r.path), ['/lessons/c']);
  assert.equal(p2.json().limit, 1);
  assert.deepEqual(past.json().data, []);
  assert.equal(past.json().offset, 9);
  assert.equal(p1.headers['x-index-digest'], p2.headers['x-index-digest']);
  assert.notEqual(p1.headers.etag, p2.headers.etag);
  assert.notEqual(p1.headers.etag, res.headers.etag);
  // Same bytes for the same representation.
  assert.equal((await request(port, '/lessons/query-index.json?offset=0&limit=2')).text, p1.text);
  assert.equal((await request(port, '/lessons/query-index.json?limit=2&offset=0&utm=x')).text, p1.text, 'unknown parameters are ignored');

  // A new commit changes the digest.
  await writeContent(ws, 'd.md', lessonPage('d', 'Урок d'));
  await publisher.publish({ pages: ['d'] });
  const changed = await request(port, '/lessons/query-index.json?offset=0&limit=2');
  assert.notEqual(changed.headers['x-index-digest'], p1.headers['x-index-digest']);
  assert.equal(changed.json().total, 4);
});

test('live: 400 for bad parameters, conditional requests (304 with the same headers), HEAD', async (t) => {
  const { store, publisher } = await querySite();
  t.after(() => publisher.close());
  await publisher.init({});
  await publisher.publish({ pages: ['help'] });
  const port = await listen(t, { store, channel: 'live' });
  for (const query of ['offset=-1', 'offset=1.5', 'offset=1e2', 'offset=%2B1', 'offset=1234567890', 'limit=0', 'limit=1001', 'limit=0000001001', 'limit=00000', 'offset=1&offset=2']) {
    const res = await request(port, `/query-index.json?${query}`);
    assert.equal(res.status, 400, query);
    assert.equal(res.headers['cache-control'], 'no-store', query);
  }
  const full = await request(port, '/query-index.json');
  const etag = full.headers.etag;
  for (const condition of [etag, `W/${etag}`, `"nope", ${etag}`, '*']) {
    const res = await request(port, '/query-index.json', { headers: { 'If-None-Match': condition } });
    assert.equal(res.status, 304, condition);
    assert.equal(res.text, '');
    for (const header of ['etag', 'x-index-digest', 'cache-tag', 'cache-control', 'cdn-cache-control', 'x-site-generation', 'content-type']) assert.equal(res.headers[header], full.headers[header], `${condition}: ${header}`);
  }
  assert.equal((await request(port, '/query-index.json', { headers: { 'If-None-Match': '"nope"' } })).status, 200);
  assert.equal((await request(port, '/query-index.json?limit=5', { headers: { 'If-None-Match': etag } })).status, 200, 'another representation');
  const head = await request(port, '/query-index.json', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  assert.equal(head.headers.etag, etag);
  assert.equal(head.headers['content-length'], full.headers['content-length']);
  const post = await request(port, '/query-index.json', { method: 'POST' });
  assert.equal(post.status, 405);
});

test('live: 404 policies (no ref, no such index, legacy release) and 503 for a missing or corrupt object', async (t) => {
  const store = createMemoryStore();
  const port = await listen(t, { store, site: 'demo', channel: 'live' });
  let res = await request(port, '/query-index.json');
  assert.equal(res.status, 404);
  assert.equal(res.headers['cache-control'], 'no-store', 'no live reference');

  const { publisher } = await querySite({ store });
  t.after(() => publisher.close());
  await publisher.init({});
  res = await request(port, '/nope.json');
  assert.equal(res.status, 404);
  assert.equal(res.headers['cdn-cache-control'], 'max-age=60');
  assert.equal(res.headers['cache-control'], 'public, max-age=0');
  assert.match(res.headers['cache-tag'], /^fw:demo:mutable,fw:demo:p:[0-9a-f]{40},fw:demo:index:\/nope\.json$/);
  assert.equal((await request(port, '/query-index.json')).json().total, 0, 'the initial release has an empty index');
  const code = (await live(store)).sr.code_release;
  const codeJson = await request(port, `/code/${code}/components/components.json`);
  assert.equal(codeJson.status, 200, 'code JSON under /code/ is not an index route');
  assert.equal(codeJson.headers['x-index-digest'], undefined);

  // 503: the object is missing (another store with the same refs but no index objects).
  const { sr } = await live(store);
  const holed = { get: async (key) => (key === indexKey(sr.indexes['/query-index.json'].digest) ? { status: 'missing' } : store.get(key)) };
  const port2 = await listen(t, { store: holed, channel: 'live' });
  res = await request(port2, '/query-index.json');
  assert.equal(res.status, 503);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['retry-after'], '30');
  const corrupt = { get: async (key) => (key === indexKey(sr.indexes['/query-index.json'].digest) ? { ...(await store.get(key)), body: Buffer.from('{}') } : store.get(key)) };
  const port3 = await listen(t, { store: corrupt, channel: 'live' });
  assert.equal((await request(port3, '/query-index.json')).status, 503);
  assert.equal((await request(port3, '/query-index.json', { headers: { 'If-None-Match': '*' } })).status, 503, 'verified before a 304');
  const down = { get: async (key) => (key.startsWith('indexes/') ? Promise.reject(new StoreError('unavailable', 'store down')) : store.get(key)) };
  const port4 = await listen(t, { store: down, channel: 'live' });
  res = await request(port4, '/query-index.json');
  assert.equal(res.status, 503);
  assert.equal(res.headers['retry-after'], '30');
});

test('legacy release without indexes: every index route answers the cacheable 404', async (t) => {
  const { store, publisher } = await querySite({ query: null });
  t.after(() => publisher.close());
  await publisher.init({});
  const port = await listen(t, { store, channel: 'live' });
  const res = await request(port, '/query-index.json');
  assert.equal(res.status, 404);
  assert.equal(res.headers['cdn-cache-control'], 'max-age=60');
  assert.equal((await request(port, '/help')).status, 404, 'pages unaffected (help not published)');
});

test('author preview: the preview release index behind auth, no-store, noindex; branch hosts 404', async (t) => {
  const { ws, store, publisher } = await querySite();
  t.after(() => publisher.close());
  await publisher.init({});
  await writeContent(ws, 'a.md', lessonPage('a', 'Draft A'));
  assert.equal((await publisher.preview({})).state, 'done');
  const port = await listen(t, { store, channel: 'preview', authToken: TOKEN });
  const unauth = await request(port, '/lessons/query-index.json', { host: 'localhost' });
  assert.equal(unauth.status, 401);
  const res = await request(port, '/lessons/query-index.json', { host: 'localhost', headers: AUTH });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json().data, [{ path: '/lessons/a', title: 'Draft A' }]);
  assert.equal(res.headers['cache-control'], 'no-store, private');
  assert.equal(res.headers['x-robots-tag'], 'noindex');
  assert.equal(res.headers['cdn-cache-control'], undefined);
  assert.equal(res.headers['cache-tag'], undefined);
  const previewRef = await readJson(store, 'refs/preview.json');
  assert.equal(res.headers['x-preview-release'], previewRef.site_release);
  const missing = await request(port, '/nope.json', { host: 'localhost', headers: AUTH });
  assert.equal(missing.status, 404);
  assert.equal(missing.headers['cache-control'], 'no-store, private');
  const branch = await request(port, '/lessons/query-index.json', { host: 'feature-x.localhost', headers: AUTH });
  assert.equal(branch.status, 404);
  assert.equal(branch.headers['x-index-unavailable'], 'branch-host');
  assert.equal(branch.headers['cache-control'], 'no-store, private');
  // Live never shows preview content.
  const livePort = await listen(t, { store, channel: 'live' });
  assert.equal((await request(livePort, '/lessons/query-index.json')).json().total, 0);
});

test('two sites: each host serves its own index with X-Foliwake-Site', async (t) => {
  const sites = [];
  for (const id of ['a', 'b']) {
    const store = createMemoryStore();
    const { ws, publisher } = await querySite({ store, site: id });
    t.after(() => publisher.close());
    await publisher.init({});
    await writeContent(ws, 'x.md', lessonPage('x', `Site ${id}`));
    await publisher.publish({ pages: ['x'] });
    sites.push({ id, store, liveHosts: [`${id}.localhost`], previewBaseHost: `preview.${id}.localhost`, defaultBranch: 'main' });
  }
  const server = await startSitesOrigin({ channel: 'live', port: 0, sites, log() {} });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  for (const id of ['a', 'b']) {
    const res = await request(port, '/lessons/query-index.json', { host: `${id}.localhost` });
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-foliwake-site'], id);
    assert.match(res.headers['cache-tag'], new RegExp(`^fw:${id}:mutable,fw:${id}:p:[0-9a-f]{40},fw:${id}:index:/lessons/query-index\\.json$`));
    assert.deepEqual(res.json().data, [{ path: '/lessons/x', title: `Site ${id}` }]);
  }
});

test('ffetch compatibility: paging with offset/limit until total yields every row once', async (t) => {
  const { ws, store, publisher } = await querySite();
  t.after(() => publisher.close());
  await publisher.init({});
  const ids = Array.from({ length: 7 }, (_, i) => `l${i}`);
  for (const id of ids) await writeContent(ws, `${id}.md`, lessonPage(id, id));
  await publisher.publish({ pages: ids });
  const port = await listen(t, { store, channel: 'live' });
  // The ffetch loop (adobe/helix-ffetch): request chunks, stop when offset + limit >= total.
  const rows = [];
  let digest = null;
  for (let offset = 0, total = Infinity; offset < total; ) {
    const res = await request(port, `/lessons/query-index.json?offset=${offset}&limit=3`);
    const sheet = res.json();
    digest ??= res.headers['x-index-digest'];
    assert.equal(res.headers['x-index-digest'], digest);
    rows.push(...sheet.data);
    total = sheet.total;
    offset += 3;
  }
  assert.deepEqual(rows.map((r) => r.title), ids);
});
