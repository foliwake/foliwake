// Sitemap without lastmod: built from the
// `sitemap.source` index under the site's canonical origin (pinned on the
// intent, recorded in the release), served at /sitemap.xml, copied on full
// rollback, purged when it changes; the project configuration key.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { buildSitemap, normalizeSitemapOrigin, sitemapKey, sitemapOriginProblem, sitemapScope } from '../../dist/publish/indexes.js';
import { ConfigError, loadProjectConfig, selectSite } from '../../dist/sites/config.js';
import { digestBytes } from '../../dist/shared/canonical.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, commitCode, git, live, makeWorkspace, open, writeContent } from './helpers.js';

after(cleanupAll);

const QUERY = `version: 1
indices:
  default:
    include: ["/**"]
    exclude: ["/help"]
    target: /query-index.json
    properties: [title]
sitemap:
  source: default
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

function request(port, pathname, { headers = {}, method = 'GET', host } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers: { ...(host ? { host } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

const locs = (xml) => [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);

test('pure: sitemap protocol bytes, XML escaping, no lastmod; origin validation and normalisation', () => {
  const { bytes, entry } = buildSitemap(['/', '/a&b', "/q'<x>\""], 'https://example.org', 'default');
  const xml = bytes.toString('utf8');
  assert.equal(
    xml,
    '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      '<url><loc>https://example.org/</loc></url>\n<url><loc>https://example.org/a&amp;b</loc></url>\n<url><loc>https://example.org/q&apos;&lt;x&gt;&quot;</loc></url>\n</urlset>\n',
  );
  assert.doesNotMatch(xml, /lastmod/);
  assert.deepEqual(entry, { digest: digestBytes(bytes), origin: 'https://example.org', urls: 3 });
  assert.equal(sitemapOriginProblem('https://example.org'), null);
  assert.equal(sitemapOriginProblem('https://example.org/'), null);
  assert.equal(normalizeSitemapOrigin('https://Example.ORG:443/'), 'https://example.org');
  assert.equal(normalizeSitemapOrigin('https://example.org:8443'), 'https://example.org:8443');
  for (const bad of ['http://example.org', 'https://example.org/x', 'https://u:p@example.org', 'https://example.org?x=1', 'https://example.org#x', 'example.org', '', 42, null]) {
    assert.ok(sitemapOriginProblem(bad), String(bad));
  }
});

test('publish builds the sitemap from the source index under the pinned origin; served with its headers', async (t) => {
  const ws = await queryWorkspace();
  const store = createMemoryStore();
  const publisher = await open(ws, store, { site: 'demo', sitemapOrigin: 'https://Example.org/' });
  t.after(() => publisher.close());
  await publisher.init({});
  let { sr } = await live(store);
  assert.deepEqual({ origin: sr.sitemap.origin, urls: sr.sitemap.urls }, { origin: 'https://example.org', urls: 0 });
  await writeContent(ws, 'a.md', lessonPage('a', 'A'));
  await publisher.publish({ pages: ['a', 'help', 'home'] });
  ({ sr } = await live(store));
  const object = await store.get(sitemapKey(sr.sitemap.digest));
  assert.equal(digestBytes(object.body), sr.sitemap.digest);
  assert.deepEqual(locs(object.body.toString('utf8')), ['https://example.org/', 'https://example.org/lessons/a'], '/help is excluded by the source index');

  const server = await startOrigin({ store, site: 'demo', channel: 'live', port: 0, log() {} });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const res = await request(port, '/sitemap.xml?x=1');
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'application/xml; charset=utf-8');
  assert.equal(res.headers['cache-control'], 'public, max-age=0');
  assert.equal(res.headers['cdn-cache-control'], 'max-age=300, stale-if-error=86400');
  assert.match(res.headers['cache-tag'], /^fw:demo:mutable,fw:demo:p:[0-9a-f]{40},fw:demo:index:\/sitemap\.xml$/);
  assert.equal(res.headers.etag, `"s1-${sr.sitemap.digest.slice('sha256:'.length)}"`);
  assert.equal(res.text, object.body.toString('utf8'));
  const notModified = await request(port, '/sitemap.xml', { headers: { 'If-None-Match': res.headers.etag } });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers['cache-tag'], res.headers['cache-tag']);
  const head = await request(port, '/sitemap.xml', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
});

test('the origin is pinned on the intent: a rebase keeps it; a changed setting takes effect at the next created release', async () => {
  const store = createMemoryStore();
  const wsA = await queryWorkspace();
  const wsB = await queryWorkspace();
  let interleave = null;
  const A = await open(wsA, store, {
    sitemapOrigin: 'https://one.example',
    hooks: {
      beforeCas: async () => {
        const fn = interleave;
        interleave = null;
        if (fn) await fn();
      },
    },
  });
  await A.init({});
  // B (another operator, configured with another origin) commits while A waits for its CAS.
  const B = await open(wsB, store, { sitemapOrigin: 'https://two.example', dbPath: path.join(wsB, '.foliwake', 'b.sqlite') });
  await writeContent(wsA, 'a.md', lessonPage('a', 'A'));
  await writeContent(wsB, 'b.md', lessonPage('b', 'B'));
  interleave = async () => assert.equal((await B.publish({ pages: ['b'] })).state, 'committed');
  const result = await A.publish({ pages: ['a'] });
  assert.equal(result.state, 'committed', JSON.stringify(result));
  assert.ok(A.history(result.operationId).some((h) => h.state === 'rebasing'));
  let { sr } = await live(store);
  assert.equal(sr.sitemap.origin, 'https://one.example', 'the rebased release keeps the origin pinned when A started');
  assert.deepEqual(locs((await store.get(sitemapKey(sr.sitemap.digest))).body.toString('utf8')), ['https://one.example/lessons/a', 'https://one.example/lessons/b']);
  A.close();
  // The setting changed (a new publisher): the next created release uses it.
  const A2 = await open(wsA, store, { sitemapOrigin: 'https://three.example' });
  assert.equal((await A2.publish({ pages: ['a'] })).state, 'noop', 'a no-op creates no release');
  assert.equal((await live(store)).sr.sitemap.origin, 'https://one.example');
  await writeContent(wsA, 'a.md', lessonPage('a', 'A2'));
  await A2.publish({ pages: ['a'] });
  ({ sr } = await live(store));
  assert.equal(sr.sitemap.origin, 'https://three.example');
  A2.close();
  B.close();
});

test('restart: a recovered operation keeps the origin pinned when it started, also when it must rebase', async () => {
  const store = createMemoryStore();
  const ws = await queryWorkspace();
  let armed = false;
  const first = await open(ws, store, {
    sitemapOrigin: 'https://pinned.example',
    hooks: { beforeCas: async () => { if (armed) { armed = false; throw new Error('simulated crash'); } } },
  });
  await first.init({});
  await writeContent(ws, 'a.md', lessonPage('a', 'A'));
  armed = true;
  await assert.rejects(first.publish({ pages: ['a'] }), /simulated crash/);
  first.close();
  // Meanwhile another operator commits: the recovered CAS is lost and the operation rebases.
  const wsB = await queryWorkspace();
  const B = await open(wsB, store, { sitemapOrigin: 'https://other.example', dbPath: path.join(wsB, '.foliwake', 'b.sqlite') });
  await writeContent(wsB, 'b.md', lessonPage('b', 'B'));
  assert.equal((await B.publish({ pages: ['b'] })).state, 'committed');
  B.close();
  // The restarted publisher is configured with yet another origin.
  const restarted = await open(ws, store, { sitemapOrigin: 'https://changed.example' });
  const report = await restarted.recover();
  const op = report.operations.find((o) => o.kind === 'content_publish');
  assert.equal(op.state, 'committed', JSON.stringify(report));
  assert.ok(restarted.history(op.operationId).some((h) => h.state === 'rebasing'));
  const { sr } = await live(store);
  assert.equal(sr.sitemap.origin, 'https://pinned.example');
  assert.deepEqual(locs((await store.get(sitemapKey(sr.sitemap.digest))).body.toString('utf8')), ['https://pinned.example/lessons/a', 'https://pinned.example/lessons/b']);
  restarted.close();
});

test('without the setting no sitemap is built (prepareCode warns); 404 on /sitemap.xml', async (t) => {
  const ws = await queryWorkspace();
  const store = createMemoryStore();
  const publisher = await open(ws, store);
  t.after(() => publisher.close());
  const prepared = await publisher.prepareCode({});
  assert.deepEqual(prepared.warnings.map((w) => w.code), ['SITEMAP_ORIGIN_MISSING']);
  await publisher.init({});
  const { sr } = await live(store);
  assert.ok(sr.indexes['/query-index.json']);
  assert.equal(sr.sitemap, undefined);
  assert.ok(!store.keys().some((k) => k.startsWith('sitemaps/')));
  const server = await startOrigin({ store, channel: 'live', port: 0, log() {} });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const res = await request(server.address().port, '/sitemap.xml');
  assert.equal(res.status, 404);
  assert.equal(res.headers['cdn-cache-control'], 'max-age=60');
});

test('full rollback copies the sitemap built with an older origin (verified); purge scope includes /sitemap.xml only when it changes', async () => {
  const ws = await queryWorkspace();
  const store = createMemoryStore();
  const scopes = [];
  const options = { sitemapOrigin: 'https://old.example', hooks: { beforeCas: async (intent) => scopes.push(intent.invalidation.urls) } };
  const first = await open(ws, store, options);
  await first.init({});
  await writeContent(ws, 'a.md', lessonPage('a', 'A'));
  await first.publish({ pages: ['a'] });
  assert.ok(scopes.at(-1).includes('/sitemap.xml'));
  await first.publish({ pages: ['help'] }); // excluded from the source index: the sitemap is unchanged
  assert.ok(!scopes.at(-1).includes('/sitemap.xml'));
  const target = await live(store);
  first.close();

  const second = await open(ws, store, { ...options, sitemapOrigin: 'https://new.example' });
  await writeContent(ws, 'b.md', lessonPage('b', 'B'));
  await second.publish({ pages: ['b'] });
  assert.equal((await live(store)).sr.sitemap.origin, 'https://new.example');

  // A corrupt reused sitemap refuses the rollback.
  const corruptKey = sitemapKey(target.sr.sitemap.digest);
  const tampered = { ...store, kind: store.kind, get: async (key) => (key === corruptKey ? { ...(await store.get(key)), body: Buffer.from('x') } : store.get(key)), putCreateOnly: (...a) => store.putCreateOnly(...a), putIfMatch: (...a) => store.putIfMatch(...a) };
  const other = await open(ws, tampered, { dbPath: path.join(ws, '.foliwake', 'other.sqlite') });
  const refused = await other.rollback({ to: target.ref.site_release });
  assert.equal(refused.code, 'PUBLISH_INDEX_INVALID', JSON.stringify(refused));
  assert.match(refused.message, /sitemap/);
  other.close();

  const rolled = await second.rollback({ to: target.ref.site_release });
  assert.equal(rolled.state, 'committed', JSON.stringify(rolled));
  const after = await live(store);
  assert.deepEqual(after.sr.sitemap, target.sr.sitemap, 'copied as it is, with the old origin');
  assert.ok(scopes.at(-1).includes('/sitemap.xml'));
  second.close();
});

test('preview: the preview release sitemap behind auth; branch hosts 404', async (t) => {
  const ws = await queryWorkspace();
  const store = createMemoryStore();
  const publisher = await open(ws, store, { sitemapOrigin: 'https://example.org' });
  t.after(() => publisher.close());
  await publisher.init({});
  await writeContent(ws, 'a.md', lessonPage('a', 'A'));
  await publisher.preview({});
  const token = 'preview-token-0123456789abcdef0123456789';
  const server = await startOrigin({ store, channel: 'preview', authToken: token, port: 0, log() {} });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const auth = { Authorization: `Basic ${Buffer.from(`preview:${token}`).toString('base64')}` };
  assert.equal((await request(port, '/sitemap.xml', { host: 'localhost' })).status, 401);
  const res = await request(port, '/sitemap.xml', { host: 'localhost', headers: auth });
  assert.equal(res.status, 200);
  assert.ok(locs(res.text).includes('https://example.org/lessons/a'));
  assert.equal(res.headers['cache-control'], 'no-store, private');
  assert.equal(res.headers['x-robots-tag'], 'noindex');
  const branch = await request(port, '/sitemap.xml', { host: 'feature.localhost', headers: auth });
  assert.equal(branch.status, 404);
  assert.equal(branch.headers['x-index-unavailable'], 'branch-host');
});

test('project configuration: sites[].sitemap.origin is a known key, validated and normalised', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-sitemap-config-'));
  try {
    const site = (extra) => ({ id: 'a', code: { root: '../a', repository: null }, sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: '../c' } }], storage: { endpoint: 'http://127.0.0.1:8333', bucket: 'foliwake-a' }, stateDir: './s', liveHosts: ['a.localhost'], previewBaseHost: 'preview.a.localhost', ...extra });
    const load = async (config) => {
      const file = path.join(dir, `c-${Math.random().toString(16).slice(2)}.json`);
      await writeFile(file, JSON.stringify(config));
      return loadProjectConfig({ file, env: {} });
    };
    assert.equal(selectSite(await load({ version: 1, sites: [site({ sitemap: { origin: 'https://Example.org/' } })] }), 'a').sitemapOrigin, 'https://example.org');
    assert.equal(selectSite(await load({ version: 1, sites: [site({})] }), 'a').sitemapOrigin, null);
    for (const [sitemap, pattern] of [
      [{ origin: 'http://example.org' }, /"sitemap\.origin" must use https/],
      [{ origin: 'https://example.org/x' }, /without path/],
      [{ origin: 'https://example.org', lastmod: true }, /unknown key "sitemap\.lastmod"/],
      ['https://example.org', /"sitemap" must be/],
    ]) {
      await assert.rejects(load({ version: 1, sites: [site({ sitemap })] }), (error) => error instanceof ConfigError && pattern.test(error.problems.join('\n')));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const NEWS_QUERY = QUERY.replace('  source: default\n', '  source: default\n  target: /news/sitemap.xml\n');

test('sitemap.target serves the sitemap at its own path; /sitemap.xml is then free for another system', async (t) => {
  const ws = await queryWorkspace(NEWS_QUERY);
  const store = createMemoryStore();
  const publisher = await open(ws, store, { site: 'demo', sitemapOrigin: 'https://www.example.com' });
  t.after(() => publisher.close());
  await publisher.init({});
  await writeContent(ws, 'a.md', lessonPage('a', 'A'));
  await publisher.publish({ pages: ['a', 'home'] });
  const { sr } = await live(store);
  assert.equal(sr.sitemap.target, '/news/sitemap.xml', 'a target other than the default is recorded');

  const server = await startOrigin({ store, site: 'demo', channel: 'live', port: 0, log() {} });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const res = await request(port, '/news/sitemap.xml');
  assert.equal(res.status, 200);
  assert.deepEqual(locs(res.text), ['https://www.example.com/', 'https://www.example.com/lessons/a']);
  assert.match(res.headers['cache-tag'], /,fw:demo:index:\/news\/sitemap\.xml$/);
  assert.equal((await request(port, '/sitemap.xml')).status, 404, 'the default path is not the sitemap');
  assert.equal((await request(port, '/other.xml')).status, 404);
});

test('the default target is not recorded; a changed target purges the old and the new path', async () => {
  const { entry } = buildSitemap(['/'], 'https://www.example.com', 'default');
  assert.equal(Object.hasOwn(entry, 'target'), false);
  const moved = buildSitemap(['/'], 'https://www.example.com', 'default', '/news/sitemap.xml').entry;
  assert.equal(moved.digest, entry.digest, 'the bytes do not depend on the target');
  assert.deepEqual(sitemapScope(entry, entry), []);
  assert.deepEqual(sitemapScope(entry, moved), ['/sitemap.xml', '/news/sitemap.xml']);
  assert.deepEqual(sitemapScope(undefined, moved), ['/news/sitemap.xml']);
  assert.deepEqual(sitemapScope(moved, undefined), ['/news/sitemap.xml']);
});
