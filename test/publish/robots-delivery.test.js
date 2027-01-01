// `robots: noindex` on a live page, and the robots.txt of the site code, as a Node origin and the Worker's origin
// behind the read broker deliver them: both go by what is live at that moment, and a site without them answers as
// before.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';

import { startSitesOrigin } from '@foliwake/origin/server';
import { sitemapKey } from '@foliwake/release-formats/indexes';
import { compileGlob } from '@foliwake/release-formats/query';
import { ROBOTS_FILE, ROBOTS_MAX_BYTES, ROBOTS_PATH } from '@foliwake/release-formats/robots-file';
import { SITE_FILE } from '@foliwake/release-formats/site-config';
import { sitemapManifestKey } from '@foliwake/release-formats/sitemap-files';
import { COMPOSE_VERSION } from '@foliwake/release-formats/release-page';
import { configFileProblems } from '../../dist/publish/code-config-checks.js';
import { codeFileKey } from '../../dist/publish/records.js';
import { canonicalBytes, digestRecord, sha256Hex } from '../../dist/shared/canonical.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { workspace as redirectSite } from '../redirects/publisher.js';
import { BOTH, ORIGIN, listen, nodeOrigin, request, workerOrigin } from './delivery-origins.js';
import { cleanupAll, commitCode, git, live, makeWorkspace, open } from './helpers.js';
import { ASKS, REVISION, liveSitemap, losingStore, sitemapSite, storeCode } from './sitemap-site.js';

after(cleanupAll);

const OPEN = 'version: 1\nallow: ["/**"]\n';
const ROBOTS = 'User-agent: *\nDisallow: /search\n';
const NAMED = `Sitemap: ${ORIGIN}/sitemap.xml\n`;
const withSitemap = (more = {}) => ({ [SITE_FILE]: ASKS, 'access.yaml': OPEN, [ROBOTS_FILE]: ROBOTS, ...more });
const committed = (result) => {
  assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  return result;
};
const NOT_KEPT = ['cdn-cache-control', 'cache-tag', 'x-cache', 'x-robots-tag', 'www-authenticate'];

/** The robots.txt is `text` for GET, HEAD and a conditional request, and no cache may keep any of the answers. */
async function assertRobots({ ask, cache }, text) {
  const kept = cache?.entries.size;
  const res = await ask(ROBOTS_PATH);
  assert.deepEqual([res.status, res.text], [200, text]);
  const etag = res.headers.get('etag');
  assert.match(etag, /^"r1-[0-9a-f]{64}"$/);
  const head = await ask(ROBOTS_PATH, { method: 'HEAD' });
  assert.deepEqual([head.status, head.text, head.headers.get('etag')], [200, '', etag]);
  assert.equal(head.headers.get('content-length'), String(Buffer.byteLength(text)));
  const same = await ask(ROBOTS_PATH, { headers: { 'If-None-Match': etag } });
  assert.deepEqual([same.status, same.text, same.headers.get('etag')], [304, '', etag]);
  for (const { headers } of [res, head, same]) {
    assert.equal(headers.get('cache-control'), 'no-store');
    assert.equal(headers.get('x-content-type-options'), 'nosniff');
    for (const header of NOT_KEPT) assert.equal(headers.get(header), null, header);
  }
  assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(cache?.entries.size, kept, 'nothing is kept');
  return etag;
}

for (const [name, start] of BOTH) {
  test(`${name} serves robots and the prepared sitemap without reading site.yaml`, async (t) => {
    const { store, release } = await sitemapSite(t);
    const { codeRelease } = committed(await release(withSitemap(), { prepared: true }));
    const from = store.log.length;
    const origin = await start(t, store);
    await assertRobots(origin, ROBOTS + NAMED);
    assert.equal((await origin.ask('/sitemap.xml')).status, 200);
    assert.equal((await origin.ask('/a')).status, 200);
    assert.ok(store.log.slice(from).every(([, key]) => key !== codeFileKey(codeRelease, SITE_FILE)));
  });

  test(`${name}: only a page with robots: noindex says so, on GET, HEAD and 304, once it is published`, async (t) => {
    const purged = [];
    const hooks = { beforeCas: (intent) => purged.push(...(intent.invalidation?.urls ?? [])) };
    const { store, write, publish, release } = await sitemapSite(t, { hooks });
    committed(await release({ 'access.yaml': OPEN }));
    const origin = await start(t, store);
    const before = await origin.ask('/a');
    assert.deepEqual([before.status, before.headers.get('x-robots-tag')], [200, null]);

    purged.length = 0;
    await write('a', { more: 'robots: noindex\n' });
    committed(await publish('a'));
    assert.ok(purged.includes('/a'), `the publication refreshes the page: ${purged}`);
    origin.cache?.entries.clear(); // what that purge does to the Worker's cache
    const etag = (await origin.ask('/a')).headers.get('etag');
    assert.notEqual(etag, before.headers.get('etag'), 'the field alone changes the validator');
    const stale = { headers: { 'If-None-Match': before.headers.get('etag') } };
    const answers = {
      GET: await origin.ask('/a'),
      HEAD: await origin.ask('/a', { method: 'HEAD' }),
      conditional: await origin.ask('/a', { headers: { 'If-None-Match': etag } }),
      'an older copy': await origin.ask('/a', stale),
    };
    const statuses = Object.values(answers).map((res) => res.status);
    assert.deepEqual(statuses, [200, 200, 304, 200]);
    for (const [how, res] of Object.entries(answers)) {
      assert.equal(res.headers.get('x-robots-tag'), 'noindex', how);
      assert.equal(res.headers.get('etag'), etag, how);
    }
    if (origin.cache) assert.equal(answers.GET.headers.get('x-cache'), 'HIT', 'a kept answer says it too');
    assert.equal((await origin.ask('/b')).headers.get('x-robots-tag'), null);

    await write('a');
    committed(await publish('a'));
    origin.cache?.entries.clear();
    const after = await origin.ask('/a');
    assert.deepEqual([after.status, after.headers.get('x-robots-tag')], [200, null]);
    assert.equal(after.headers.get('etag'), before.headers.get('etag'));
    assert.equal((await origin.ask('/a', { headers: { 'If-None-Match': etag } })).status, 200);
  });
}

/** The ETag of a composed page of a site without settings, as an engine made it before any page said `noindex`. */
function etagBefore({ page_id, body, metadata, media }, code, htmlContract) {
  const entry = digestRecord({ page_id, body, metadata, media, html_contract: htmlContract });
  const validator = { entry, code, compose: COMPOSE_VERSION, env: 'live' };
  return `"h1-${sha256Hex(canonicalBytes(validator))}"`;
}

test('a copy from an engine before the header is not confirmed; every other page keeps its ETag', async (t) => {
  const { store, write, publish } = await sitemapSite(t);
  await write('a', { more: 'robots: noindex\n' });
  committed(await publish('a'));
  const { sr, cr } = await live(store);
  const older = (path) => etagBefore(cr.entries[path], sr.code_release, cr.html_contract);
  const { ask } = await nodeOrigin(t, store, { liveUrl: null });
  const kept = await ask('/b', { headers: { 'If-None-Match': older('/b') } });
  assert.deepEqual([kept.status, kept.headers.get('etag')], [304, older('/b')], 'a page that says nothing new');
  const sent = await ask('/a', { headers: { 'If-None-Match': older('/a') } });
  assert.deepEqual([sent.status, sent.headers.get('x-robots-tag')], [200, 'noindex']);
  assert.notEqual(sent.headers.get('etag'), older('/a'));
});

test('the robots.txt of the code is served as it is to anybody, the same on Node and on the Worker', async (t) => {
  const { store, plain, publisher, release } = await sitemapSite(t);
  committed(await release({ [ROBOTS_FILE]: ROBOTS }));
  const node = await nodeOrigin(t, store);
  const worker = await workerOrigin(t, store);
  assert.equal(await assertRobots(node, ROBOTS), await assertRobots(worker, ROBOTS));
  assert.equal((await worker.ask('/a')).status, 401, 'the code has no access.yaml: the Worker closes its pages');
  for (const address of ['/robots.txt/', '/Robots.txt', '/a/robots.txt', '/robots.txt.plain.html']) {
    assert.notEqual((await node.ask(address)).status, 200, address);
  }

  committed(await release({ [ROBOTS_FILE]: '', 'access.yaml': 'version: 1\nallow: ["/x"]\ndeny: ["/robots.txt"]\n' }));
  for (const origin of [node, worker]) await assertRobots(origin, '');

  committed(await publisher.rollbackCode({ to: plain, requestedBy: 'test' }));
  const gone = await node.ask(ROBOTS_PATH);
  assert.deepEqual([gone.status, gone.headers.get('content-type')], [404, 'text/html; charset=utf-8']);
  assert.equal(gone.headers.get('cdn-cache-control'), 'max-age=60', 'the page that was not found, as before');
  assert.equal((await worker.ask(ROBOTS_PATH)).status, 401);
});

for (const [name, start] of BOTH) {
  test(`${name}: the last line names the sitemap while anybody may read it, and no longer`, async (t) => {
    const { store, publisher, release } = await sitemapSite(t);
    const { codeRelease: quiet } = committed(await release({ [ROBOTS_FILE]: ROBOTS, 'access.yaml': OPEN }));
    const origin = await start(t, store);
    await assertRobots(origin, ROBOTS);

    committed(await release(withSitemap()));
    await assertRobots(origin, ROBOTS + NAMED);
    assert.equal((await origin.ask('/sitemap.xml')).status, 200);
    committed(await release(withSitemap({ [SITE_FILE]: 'version: 1\nsitemap: { target: /map.xml }\n' })));
    await assertRobots(origin, `${ROBOTS}Sitemap: ${ORIGIN}/map.xml\n`);
    committed(await release(withSitemap({ [ROBOTS_FILE]: 'User-agent: *\nAllow: /' })));
    await assertRobots(origin, `User-agent: *\nAllow: /\n${NAMED}`);
    committed(await release(withSitemap({ [ROBOTS_FILE]: '' })));
    await assertRobots(origin, NAMED);
    const own = 'User-agent: *\nAllow: /\n  sitemap : https://cdn.example.com/all.xml\n';
    committed(await release(withSitemap({ [ROBOTS_FILE]: own })));
    await assertRobots(origin, own);

    committed(await release(withSitemap({ 'access.yaml': `${OPEN}deny: ["/sitemap-1.xml"]\n` })));
    await assertRobots(origin, ROBOTS);
    committed(await release(withSitemap()));
    committed(await publisher.unpublish({ pages: ['a', 'b'], requestedBy: 'test' }));
    await assertRobots(origin, ROBOTS);
    committed(await publisher.publish({ pages: ['a'], requestedBy: 'test' }));
    await assertRobots(origin, ROBOTS + NAMED);
    committed(await publisher.rollbackCode({ to: quiet, requestedBy: 'test' }));
    await assertRobots(origin, ROBOTS);
  });

  test(`${name}: another live address, or a sitemap whose list is lost, leaves the file as it is`, async (t) => {
    const { store, gone } = losingStore(createMemoryStore());
    const { release } = await sitemapSite(t, { store });
    committed(await release(withSitemap()));
    for (const liveUrl of ['https://new.example.com', null]) {
      await assertRobots(await start(t, store, { liveUrl }), ROBOTS);
    }
    const origin = await start(t, store);
    await assertRobots(origin, ROBOTS + NAMED);
    const { entry } = await liveSitemap(store);
    gone.add(sitemapManifestKey(entry.manifest));
    await assertRobots(origin, ROBOTS);
    assert.equal((await origin.ask('/sitemap.xml')).status, 503);
    const said = origin.logged.filter((line) => line.includes('is not shown'));
    assert.equal(said.length, 1, said.join('\n'));
    gone.clear();
    await assertRobots(origin, ROBOTS + NAMED);
  });

  test(`${name}: a robots.txt that is lost or changed in the store is 503, never another file`, async (t) => {
    const { store, gone } = losingStore(createMemoryStore());
    const { release } = await sitemapSite(t, { store });
    const { codeRelease } = committed(await release(withSitemap()));
    const origin = await start(t, store);
    const etag = await assertRobots(origin, ROBOTS + NAMED);
    gone.add(codeFileKey(codeRelease, ROBOTS_FILE));
    for (const options of [{}, { method: 'HEAD' }, { headers: { 'If-None-Match': etag } }]) {
      const res = await origin.ask(ROBOTS_PATH, options);
      assert.deepEqual([res.status, res.headers.get('cache-control')], [503, 'no-store'], JSON.stringify(options));
      assert.equal(res.headers.get('etag'), null);
    }
    gone.clear();
    await assertRobots(origin, ROBOTS + NAMED);
  });
}

test('an emergency restriction takes the line away; the broker gives the route the list of parts only', async (t) => {
  const { store, publisher, release } = await sitemapSite(t);
  const { codeRelease: quiet } = committed(await release({ [ROBOTS_FILE]: ROBOTS, 'access.yaml': OPEN }));
  committed(await release(withSitemap()));
  const worker = await workerOrigin(t, store, { verifyToken: async () => true });
  const { entry, manifest } = await liveSitemap(store);
  const list = sitemapManifestKey(entry.manifest);
  const read = (key, token = null) => worker.broker.read(key, { path: ROBOTS_PATH, token });
  await assertRobots(worker, ROBOTS + NAMED);
  assert.equal((await read(list)).status, 'ok');
  for (const key of [sitemapKey(manifest.index), sitemapKey(manifest.parts[0][1])]) {
    await assert.rejects(read(key, 'token'), /refused/, key);
  }

  worker.deny.push(compileGlob('/b'));
  await assertRobots(worker, ROBOTS);
  await assert.rejects(read(list, 'token'), /refused/);
  worker.deny.push(compileGlob(ROBOTS_PATH));
  const closed = await worker.ask(ROBOTS_PATH);
  assert.deepEqual([closed.status, closed.headers.get('cache-control')], [403, 'no-store']);
  worker.deny.length = 0;
  await assertRobots(worker, ROBOTS + NAMED);
  // A delivery that reads the store itself decides the same, without a broker to refuse the list.
  const access = { verifyToken: async () => false, emergencyDeny: [compileGlob('/b')] };
  const direct = await nodeOrigin(t, store, { access });
  assert.equal((await direct.ask('/sitemap.xml')).status, 403);
  await assertRobots(direct, ROBOTS);
  assert.deepEqual(direct.logged, []);

  committed(await publisher.rollbackCode({ to: quiet, requestedBy: 'test' }));
  await assert.rejects(read(list, 'token'), /refused/, 'the list of a release that is not live');
  await assertRobots(worker, ROBOTS);
});

test('a preview and a branch host have no robots.txt, and every answer of theirs says noindex', async (t) => {
  const { store, publisher, release } = await sitemapSite(t);
  committed(await release(withSitemap()));
  committed(await publisher.preview({ requestedBy: 'test' }));
  const preview = await listen(t, { store, channel: 'preview' });
  for (const options of [{}, { headers: { Host: 'feature.localhost' } }]) {
    const res = await preview.ask(ROBOTS_PATH, options);
    assert.equal(res.status, 404, JSON.stringify(options));
    assert.equal(res.headers.get('cache-control'), 'no-store, private');
    assert.equal(res.headers.get('x-robots-tag'), 'noindex');
    assert.doesNotMatch(res.text, /Disallow|Sitemap/);
  }
});

test('the file comes before a redirect from its address, and the redirect answers again without it', async (t) => {
  const site = await redirectSite(t);
  await site.table('/robots.txt,/new,\n/old,/new,');
  const preview = committed(await site.publisher.preview()).siteRelease;
  committed(await site.publish(preview, ['new']));
  const { ask } = await nodeOrigin(t, site.store);
  const moved = await ask(ROBOTS_PATH);
  assert.deepEqual([moved.status, moved.headers.get('location')], [301, '/new']);

  const before = (await live(site.store)).sr.code_release;
  const codeRelease = await storeCode(site.store, before, { [ROBOTS_FILE]: ROBOTS });
  committed(await site.publisher.promoteCode({ codeRelease, sourceRevision: REVISION, requestedBy: 'test' }));
  await assertRobots({ ask }, ROBOTS);
  assert.equal((await ask('/old')).status, 301, 'the other rows are as they were');
  committed(await site.publisher.rollbackCode({ to: before, requestedBy: 'test' }));
  assert.equal((await ask(ROBOTS_PATH)).status, 301);
});

test('each site of one server has its own robots.txt, or none', async (t) => {
  const [one, other] = [await sitemapSite(t), await sitemapSite(t)];
  committed(await one.release(withSitemap()));
  const site = (id, { store }) => ({ id, store, liveHosts: [`${id}.localhost`], liveUrl: ORIGIN });
  const sites = [site('one', one), site('other', other)];
  const server = await startSitesOrigin({ channel: 'live', port: 0, sites, log() {} });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const ask = (id) => request(server.address().port, ROBOTS_PATH, { headers: { Host: `${id}.localhost` } });
  const [mine, none] = [await ask('one'), await ask('other')];
  assert.deepEqual([mine.status, mine.text], [200, ROBOTS + NAMED]);
  assert.deepEqual([none.status, none.headers.get('content-type')], [404, 'text/html; charset=utf-8']);
});

test('a robots.txt committed at the root of the site code is captured with its release, and checked', async (t) => {
  const ws = await makeWorkspace();
  await writeFile(path.join(ws, ROBOTS_FILE), ROBOTS);
  git(ws, 'add', ROBOTS_FILE);
  commitCode(ws, 'robots');
  const store = createMemoryStore();
  const publisher = await open(ws, store, { liveUrl: ORIGIN });
  t.after(() => publisher.close());
  committed(await publisher.init({ requestedBy: 'test' }));
  const code = (await live(store)).sr.code_release;
  const stored = await store.get(codeFileKey(code, ROBOTS_FILE));
  assert.deepEqual([stored.status, stored.contentType], ['ok', 'text/plain; charset=utf-8']);
  const node = await nodeOrigin(t, store);
  await assertRobots(node, ROBOTS);
  const asCode = await node.ask(`/code/${code}/${ROBOTS_FILE}`);
  assert.deepEqual([asCode.status, asCode.text], [200, ROBOTS], 'a code file like the others');

  await writeFile(path.join(ws, ROBOTS_FILE), `${ROBOTS}Disallow: /new\n`);
  const dirty = await publisher.prepareCode({ requestedBy: 'test' });
  assert.equal(dirty.code, 'CODE_INPUTS_DIRTY');
  assert.match(dirty.message, /uncommitted changes: robots\.txt \(\w+\)\. Commit or discard them/);

  const problemsOf = (bytes) => configFileProblems(new Map([[ROBOTS_FILE, bytes]]));
  assert.deepEqual(problemsOf(Buffer.alloc(ROBOTS_MAX_BYTES, 'a')), []);
  assert.match(problemsOf(Buffer.alloc(ROBOTS_MAX_BYTES + 1, 'a'))[0], /robots\.txt has 512001 bytes/);
  assert.match(problemsOf(Buffer.from([0x55, 0xff, 0xfe]))[0], /robots\.txt must be text in UTF-8/);
});
