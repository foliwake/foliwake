// Query index behind a real Varnish: index JSON
// is cached under the HTML policy, path bans evict every pagination variant,
// the recovery all-mutable ban evicts JSON and cached 404s of removed targets,
// and in the multi-site VCL it stays within one site.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { createVarnishPurger } from '../../dist/cdn/varnish.js';
import { startOrigin, startSitesOrigin } from '@foliwake/origin/server';
import { createMemoryStore } from '../../dist/store/memory.js';
import { startVarnish } from '../helpers/varnish.js';
import { startSitesVarnish } from '../helpers/varnish-sites.js';
import { cleanupAll, commitCode, git, makeWorkspace, open, writeContent } from '../publish/helpers.js';

after(cleanupAll);

const QUERY = `version: 1
indices:
  lessons:
    include: ["/lessons/**"]
    target: /lessons/query-index.json
    properties: [title]
`;

const lessonPage = (id, title) => `---
id: ${id}
path: /lessons/${id}
title: ${title}
---

# ${title}
`;

async function queryWorkspace(query = QUERY) {
  const ws = await makeWorkspace();
  await writeFile(path.join(ws, 'query.yaml'), query);
  git(ws, 'add', 'query.yaml');
  commitCode(ws, 'query config');
  return ws;
}

function get(port, pathname, host) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, headers: host ? { host } : {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, cache: res.headers['x-cache'], digest: res.headers['x-index-digest'], text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('query index behind Varnish (single-site VCL)', () => {
  let ws;
  let store;
  let origin;
  let varnish;
  let publisher;
  let port;

  before(async () => {
    ws = await queryWorkspace();
    store = createMemoryStore();
    origin = await startOrigin({ store, site: 'test', channel: 'live', port: 0, log() {} });
    varnish = await startVarnish({ backendPort: origin.address().port });
    port = Number(new URL(varnish.endpoint).port);
    publisher = await open(ws, store, { site: 'test', purger: createVarnishPurger({ endpoint: varnish.endpoint, token: varnish.token }), settleDelayMs: 200 });
    await publisher.init({});
    await writeContent(ws, 'a.md', lessonPage('a', 'A'));
    await publisher.publish({ pages: ['a'] });
    await publisher.runInvalidations({ wait: true });
    await varnish.waitForProbe();
  });

  after(async () => {
    publisher?.close();
    await varnish?.remove();
    await new Promise((resolve) => (origin ? origin.close(resolve) : resolve()));
  });

  test('index JSON is cached; a publish evicts every pagination variant through the path ban', async () => {
    await get(port, '/lessons/query-index.json');
    await get(port, '/lessons/query-index.json?limit=1');
    const hit = await get(port, '/lessons/query-index.json');
    const hitPage = await get(port, '/lessons/query-index.json?limit=1');
    assert.equal(hit.cache, 'HIT');
    assert.equal(hitPage.cache, 'HIT');
    assert.equal(JSON.parse(hit.text).total, 1);

    await writeContent(ws, 'b.md', lessonPage('b', 'B'));
    assert.equal((await publisher.publish({ pages: ['b'] })).state, 'committed');
    await publisher.runInvalidations({ wait: true });
    const fresh = await get(port, '/lessons/query-index.json');
    const freshPage = await get(port, '/lessons/query-index.json?limit=1');
    assert.equal(fresh.cache, 'MISS');
    assert.equal(freshPage.cache, 'MISS');
    assert.equal(JSON.parse(fresh.text).total, 2);
    assert.notEqual(fresh.digest, hit.digest);
  });

  test('recovery without a database: the all-mutable ban evicts index JSON and the cached 404 of a removed target', async () => {
    // A cached 404 of a target that does not exist yet, and the cached index.
    assert.equal((await get(port, '/lessons/index.json')).status, 404);
    assert.equal((await get(port, '/lessons/index.json')).cache, 'HIT', 'the 404 is cached (max-age=60)');
    await get(port, '/lessons/query-index.json');
    assert.equal((await get(port, '/lessons/query-index.json')).cache, 'HIT');
    // Another publisher (other database, no cache) renames the target and publishes: this
    // publisher's database cannot explain that release, so its recovery queues all-mutable.
    const other = await open(ws, store, { site: 'test', dbPath: path.join(ws, '.foliwake', 'other.sqlite'), purger: null });
    await writeFile(path.join(ws, 'query.yaml'), QUERY.replace('/lessons/query-index.json', '/lessons/index.json'));
    git(ws, 'add', 'query.yaml');
    commitCode(ws, 'rename target');
    const prepared = await other.prepareCode({});
    assert.equal((await other.promoteCode({ codeRelease: prepared.codeRelease })).state, 'done');
    other.close();
    const fresh = await open(ws, store, { site: 'test', dbPath: path.join(ws, '.foliwake', 'fresh.sqlite'), purger: createVarnishPurger({ endpoint: varnish.endpoint, token: varnish.token }), settleDelayMs: 200 });
    const report = await fresh.recover();
    assert.ok(report.operations.some((o) => o.kind === 'recovery_purge'), JSON.stringify(report));
    await fresh.runInvalidations({ wait: true });
    assert.ok(fresh.purgeLog().some((e) => e.allMutable));
    fresh.close();
    const renamed = await get(port, '/lessons/index.json');
    assert.equal(renamed.status, 200, 'the cached 404 was evicted');
    assert.equal(renamed.cache, 'MISS');
    const removed = await get(port, '/lessons/query-index.json');
    assert.equal(removed.status, 404, 'the old target is gone');
    assert.equal(removed.cache, 'MISS');
  });

  test('a code release purges all HTML and its index paths in one request', async () => {
    await get(port, '/lessons/index.json');
    assert.equal((await get(port, '/lessons/index.json')).cache, 'HIT');
    await writeFile(path.join(ws, 'query.yaml'), QUERY.replace('properties: [title]', 'properties: [id, title]').replace('/lessons/query-index.json', '/lessons/index.json'));
    git(ws, 'add', 'query.yaml');
    commitCode(ws, 'another column');
    const prepared = await publisher.prepareCode({});
    assert.equal((await publisher.promoteCode({ codeRelease: prepared.codeRelease })).state, 'committed');
    await publisher.runInvalidations({ wait: true });
    const after = await get(port, '/lessons/index.json');
    assert.equal(after.cache, 'MISS');
    assert.deepEqual(JSON.parse(after.text).columns, ['path', 'id', 'title']);
  });
});

describe('query index behind Varnish (multi-site VCL)', () => {
  const sites = {};
  let server;
  let varnish;

  before(async () => {
    for (const id of ['a', 'b']) {
      const ws = await queryWorkspace();
      const store = createMemoryStore();
      const publisher = await open(ws, store, { site: id, purger: null });
      await publisher.init({});
      await writeContent(ws, 'x.md', lessonPage('x', `Site ${id}`));
      await publisher.publish({ pages: ['x'] });
      sites[id] = { id, ws, store, publisher };
    }
    server = await startSitesOrigin({
      channel: 'live',
      port: 0,
      sites: Object.values(sites).map((s) => ({ id: s.id, store: s.store, liveHosts: [`${s.id}.localhost`], previewBaseHost: `preview.${s.id}.localhost`, defaultBranch: 'main' })),
      log() {},
    });
    varnish = await startSitesVarnish({ backendPort: server.address().port, sites: Object.values(sites).map((s) => ({ id: s.id, hosts: [`${s.id}.localhost`] })) });
    await varnish.waitForProbe();
  });

  after(async () => {
    for (const s of Object.values(sites)) s.publisher.close();
    await varnish?.remove();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
  });

  test('each site caches its own index; the all-mutable ban of one site leaves the other cached', async () => {
    for (const id of ['a', 'b']) {
      await get(varnish.port, '/lessons/query-index.json', `${id}.localhost`);
      const hit = await get(varnish.port, '/lessons/query-index.json', `${id}.localhost`);
      assert.equal(hit.cache, 'HIT', id);
      assert.deepEqual(JSON.parse(hit.text).data, [{ path: '/lessons/x', title: `Site ${id}` }]);
    }
    await createVarnishPurger({ endpoint: varnish.endpoint, token: varnish.tokens.a }).purge({ urls: [], allHtml: false, allMutable: true });
    assert.equal((await get(varnish.port, '/lessons/query-index.json', 'a.localhost')).cache, 'MISS');
    assert.equal((await get(varnish.port, '/lessons/query-index.json', 'b.localhost')).cache, 'HIT');
  });
});
