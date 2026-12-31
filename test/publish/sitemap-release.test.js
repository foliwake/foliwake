// The sitemap of site.yaml in the operations on live: built again from the final pair of content and code by each of
// them, named by the site release and stored with it. A rollback that would show more than live asks first.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, test } from 'node:test';

import { startOrigin } from '@foliwake/origin/server';
import { sitemapKey } from '@foliwake/release-formats/indexes';
import { SITE_FILE } from '@foliwake/release-formats/site-config';
import { sitemapManifestKey } from '@foliwake/release-formats/sitemap-files';
import { isMutableKey } from '@foliwake/versioned-repository/foliwake-records';
import { isMovedKey } from '../../dist/operations/storage-move/records.js';
import { codeFileKey } from '../../dist/publish/records.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, live, makeWorkspace, open, writeContent, writes } from './helpers.js';
import { ASKS, REVISION, liveSitemap, losingStore, page, sitemapSite } from './sitemap-site.js';

after(cleanupAll);

const ORIGIN = 'https://www.example.com';
const urls = (...paths) => paths.map((path) => ORIGIN + path);
const OPEN = 'version: 1\nallow: ["/**"]\n';
const CLOSED_B = `${OPEN}deny: ["/b"]\n`;
const asking = (access) => ({ [SITE_FILE]: ASKS, ...(access ? { 'access.yaml': access } : {}) });

const committed = (result) => {
  assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  return result;
};
const sitemapWrites = (store, from) =>
  writes(store, from)
    .map(([, key]) => key)
    .filter((key) => key.startsWith('sitemap'));

test('without the line there is no field and no object, whatever the site has', async (t) => {
  const { store, publish, write } = await sitemapSite(t);
  await write('a', { text: 'changed' });
  committed(await publish('a'));
  assert.equal((await live(store)).sr.sitemap_files, undefined);
  assert.equal(
    store.keys().some((key) => key.startsWith('sitemap')),
    false,
  );
});

test('settings without the line cost no read: site.yaml is read once by a code release, as before', async (t) => {
  const { store, release } = await sitemapSite(t);
  const from = store.log.length;
  const { codeRelease } = committed(await release({ [SITE_FILE]: 'version: 1\n', 'access.yaml': OPEN }));
  const readsOf = (file) =>
    store.log.slice(from).filter(([op, key]) => op === 'get' && key === codeFileKey(codeRelease, file)).length;
  assert.deepEqual([readsOf(SITE_FILE), readsOf('access.yaml')], [1, 1]);
});

test('a code release with the line builds it; a page that comes or goes changes it, new text does not', async (t) => {
  const { store, publisher, publish, write, release } = await sitemapSite(t);
  committed(await release());
  const first = await liveSitemap(store);
  assert.deepEqual(first.urls, urls('/a', '/b'));
  assert.deepEqual(
    [first.entry.origin, first.entry.target, first.entry.parts, first.entry.urls],
    [ORIGIN, '/sitemap.xml', 1, 2],
  );

  let from = store.log.length;
  await write('a', { text: 'changed' });
  committed(await publish('a'));
  assert.deepEqual((await liveSitemap(store)).entry, first.entry);
  assert.deepEqual(sitemapWrites(store, from), [], 'neither a file nor the manifest is sent again');

  from = store.log.length;
  await write('c');
  committed(await publish('c'));
  assert.deepEqual((await liveSitemap(store)).urls, urls('/a', '/b', '/c'));
  const order = sitemapWrites(store, from);
  assert.equal(order.length, 2, 'the part and the manifest: the index names the same parts');
  assert.match(order.at(-1), /^sitemap-manifests\//, 'the manifest after the files it names');

  committed(await publisher.unpublish({ pages: ['a'], requestedBy: 'test' }));
  assert.deepEqual((await liveSitemap(store)).urls, urls('/b', '/c'));
  committed(await publisher.unpublish({ pages: ['b', 'c'], requestedBy: 'test' }));
  assert.equal(await liveSitemap(store), null, 'no page: no sitemap');
});

test('it is not served without a live address, nor by its store keys, and a preview builds none', async (t) => {
  const { store, publisher, release } = await sitemapSite(t);
  committed(await release());
  committed(await publisher.preview({ requestedBy: 'test' }));
  assert.equal(
    store.keys().some((key) => key.startsWith('preview/sitemap')),
    false,
  );
  const { entry, manifest } = await liveSitemap(store);
  const server = await startOrigin({ store, channel: 'live', port: 0, log() {} });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const statusOf = async (route) => (await fetch(`http://127.0.0.1:${server.address().port}${route}`)).status;
  const keys = [sitemapManifestKey(entry.manifest), sitemapKey(manifest.index)];
  for (const route of ['/sitemap.xml', '/sitemap-1.xml', ...keys.map((key) => `/${key}`)]) {
    assert.equal(await statusOf(route), 404, route);
  }
  assert.equal(await statusOf('/a'), 200);
});

test('the sitemap of query.yaml goes on beside it as it was', async (t) => {
  const query = 'version: 1\nindices:\n  all: { include: ["/**"], target: /all.json, properties: [title] }\n';
  const files = { ...asking(), 'query.yaml': `${query}sitemap: { source: all, target: /old.xml }\n` };
  const { store, release } = await sitemapSite(t, { sitemapOrigin: 'https://old.example.com' });
  committed(await release(files));
  const { sr } = await live(store);
  assert.deepEqual([sr.sitemap.origin, sr.sitemap.target, sr.sitemap.urls], ['https://old.example.com', '/old.xml', 2]);
  assert.equal(sr.sitemap_files.origin, ORIGIN);
});

test('pages that the rules close, `noindex` pages and a Worker without rules are left out', async (t) => {
  const { store, write, publish, release } = await sitemapSite(t);
  await write('c', { more: 'robots: noindex\n' });
  committed(await publish('c'));
  committed(await release(asking(CLOSED_B)));
  const { urls: listed, manifest } = await liveSitemap(store);
  assert.deepEqual(listed, urls('/a'));
  const { sr } = await live(store);
  const { body } = await store.get(`code-releases/${sr.code_release}.json`);
  assert.equal(manifest.access, JSON.parse(body.toString('utf8')).files['access.yaml']);

  const worker = await sitemapSite(t, { deliveryCeiling: { maxAssetBytes: 1024 * 1024 } });
  committed(await worker.release());
  assert.equal(await liveSitemap(worker.store), null);
  committed(await worker.release(asking(OPEN)));
  assert.deepEqual((await liveSitemap(worker.store)).urls, urls('/a', '/b'));
});

test('an access.yaml that is gone from the store refuses the publication', async (t) => {
  const { store, gone } = losingStore(createMemoryStore());
  const { ws, write, release } = await sitemapSite(t, { store });
  const { codeRelease } = committed(await release(asking(OPEN)));
  const before = (await live(store)).ref;
  gone.add(codeFileKey(codeRelease, 'access.yaml'));
  await write('c');
  const refused = await (await reopened(t, { ws, store }, { liveUrl: ORIGIN })).publish('c');
  assert.equal(refused.code, 'PUBLISH_INDEX_INVALID');
  assert.match(refused.message, /access\.yaml is listed by the code release and missing/);
  assert.deepEqual((await live(store)).ref, before);
});

test('a file that is gone from the store is stored again by the next release', async (t) => {
  const { store, gone } = losingStore(createMemoryStore());
  const { publish, write, release } = await sitemapSite(t, { store });
  committed(await release());
  const { entry, manifest } = await liveSitemap(store);
  const lost = [sitemapKey(manifest.parts[0][1]), sitemapManifestKey(entry.manifest)];
  for (const key of lost) {
    gone.add(key);
    await write('a', { text: `without ${key}` });
    committed(await publish('a'));
    assert.equal(gone.has(key), false, key);
  }
  assert.deepEqual((await liveSitemap(store)).entry, entry);
});

async function reopened(t, { ws, store }, options) {
  const hooks = { beforeCas: (intent) => scopes.push(intent.invalidation.all_html) };
  const scopes = [];
  const publisher = await open(ws, store, { hooks, ...options });
  t.after(() => publisher.close());
  return { scopes, publish: (...pages) => publisher.publish({ pages, requestedBy: 'test' }), publisher };
}

test('a new live address is reason enough for a release: the files move, and all HTML is refreshed', async (t) => {
  const site = await sitemapSite(t);
  const { codeRelease } = committed(await site.release());
  assert.equal((await site.publish('a')).state, 'noop', 'nothing changed');

  const moved = await reopened(t, site, { liveUrl: 'http://New.example.com:80/' });
  const before = (await live(site.store)).sr;
  committed(await moved.publish('a'));
  const now = await live(site.store);
  assert.equal(now.sr.content_release, before.content_release);
  assert.deepEqual((await liveSitemap(site.store)).urls, ['http://new.example.com/a', 'http://new.example.com/b']);
  assert.deepEqual(moved.scopes, [true]);
  assert.equal((await moved.publish('a')).state, 'noop', 'once');

  const without = await reopened(t, site, {});
  committed(await without.publish('a'));
  assert.equal(await liveSitemap(site.store), null, 'no address: no sitemap');
  assert.equal((await without.publish('a')).state, 'noop');

  const back = await reopened(t, site, { liveUrl: ORIGIN });
  const promoted = await back.publisher.promoteCode({ codeRelease, sourceRevision: REVISION, requestedBy: 'test' });
  assert.ok(['committed', 'done'].includes(promoted.state), 'the same code again does it too');
  assert.deepEqual((await liveSitemap(site.store)).urls, urls('/a', '/b'));
});

test('a publication that lost the race is built again with the pages of the other', async (t) => {
  const store = createMemoryStore();
  const other = {};
  let isArmed = false;
  const beforeCas = async () => {
    if (!isArmed) return;
    isArmed = false;
    committed(await other.publisher.publish({ pages: ['d'], requestedBy: 'test' }));
  };
  const site = await sitemapSite(t, { store, hooks: { beforeCas } });
  committed(await site.release());
  const ws = await makeWorkspace();
  await writeContent(ws, 'd.md', page('d'));
  other.publisher = await open(ws, store, { liveUrl: ORIGIN, dbPath: path.join(ws, '.foliwake', 'other.sqlite') });
  t.after(() => other.publisher.close());
  await site.write('c');
  isArmed = true;
  committed(await site.publish('c'));
  assert.deepEqual((await liveSitemap(store)).urls, urls('/a', '/b', '/c', '/d'));
});

test('a rollback of content builds the list again; one that shows no more than live does not ask', async (t) => {
  const { store, publisher, write, publish, release } = await sitemapSite(t);
  committed(await release());
  const two = (await live(store)).ref.site_release;
  const first = await liveSitemap(store);
  await write('c');
  committed(await publish('c'));
  const from = store.log.length;
  const before = new Set(store.log.map(([, key]) => key));
  committed(await publisher.rollback({ to: two, requestedBy: 'test' }));
  assert.deepEqual((await liveSitemap(store)).entry, first.entry);
  assert.deepEqual(
    sitemapWrites(store, from).filter((key) => !before.has(key)),
    [],
    'no other files',
  );
});

test('a page that was unpublished comes back into the list when live has no rule against it', async (t) => {
  const { store, publisher, release } = await sitemapSite(t);
  committed(await release());
  const two = (await live(store)).ref.site_release;
  committed(await publisher.unpublish({ pages: ['b'], requestedBy: 'test' }));
  committed(await publisher.rollback({ to: two, requestedBy: 'test' }));
  assert.deepEqual((await liveSitemap(store)).urls, urls('/a', '/b'));
});

test('a rollback that would show a closed page is refused, and goes on with a yes to that result only', async (t) => {
  const { store, publisher, release, write, publish } = await sitemapSite(t);
  const { codeRelease } = committed(await release(asking(OPEN)));
  const open_ = (await live(store)).ref.site_release;
  committed(await release(asking(CLOSED_B)));
  assert.deepEqual((await liveSitemap(store)).urls, urls('/a'));

  for (const rollback of [
    (more) => publisher.rollback({ to: open_, requestedBy: 'test', ...more }),
    (more) => publisher.rollbackCode({ to: codeRelease, requestedBy: 'test', ...more }),
  ]) {
    const before = await live(store);
    const refused = await rollback();
    assert.equal(refused.code, 'SITEMAP_WIDER', JSON.stringify(refused));
    assert.deepEqual([refused.widerSitemap.count, refused.widerSitemap.examples], [1, ['/b']]);
    assert.doesNotMatch(refused.message, /\/b/, 'addresses are in the details only');
    assert.deepEqual((await live(store)).ref, before.ref);

    // Something else went live meanwhile: that yes was for another live release.
    await write('a', { text: `before ${before.ref.site_release}` });
    committed(await publish('a'));
    const old = await rollback({ acceptWiderSitemap: refused.widerSitemap.accept });
    assert.equal(old.code, 'SITEMAP_WIDER');
    assert.notEqual(old.widerSitemap.accept, refused.widerSitemap.accept);

    const done = committed(await rollback({ acceptWiderSitemap: old.widerSitemap.accept }));
    assert.equal(done.widerSitemap, undefined);
    assert.deepEqual((await liveSitemap(store)).urls, urls('/a', '/b'));
    committed(await release(asking(CLOSED_B)));
  }
});

test('a rollback asks before it turns a sitemap on, and for a page that is `noindex` elsewhere now', async (t) => {
  const { store, publisher, plain, release, write, publish } = await sitemapSite(t);
  const { codeRelease } = committed(await release());
  const listed = (await live(store)).ref.site_release;
  await write('b', { path: '/moved', more: 'robots: noindex\n' });
  committed(await publish('b'));
  const hidden = await publisher.rollback({ to: listed, requestedBy: 'test' });
  assert.deepEqual([hidden.code, hidden.widerSitemap?.examples], ['SITEMAP_WIDER', ['/b']]);

  committed(await publisher.rollbackCode({ to: plain, requestedBy: 'test' }));
  assert.equal(await liveSitemap(store), null);
  const on = await publisher.rollbackCode({ to: codeRelease, requestedBy: 'test' });
  assert.deepEqual([on.code, on.widerSitemap?.examples], ['SITEMAP_WIDER', ['/a']]);
});

test('an agreed rollback that was interrupted is recovered as it was agreed', async (t) => {
  const site = await sitemapSite(t);
  const { codeRelease } = committed(await site.release(asking(OPEN)));
  committed(await site.release(asking(CLOSED_B)));
  const { widerSitemap } = await site.publisher.rollbackCode({ to: codeRelease, requestedBy: 'test' });
  const crash = () => {
    throw new Error('simulated crash');
  };
  const crashing = await open(site.ws, site.store, { liveUrl: ORIGIN, hooks: { beforeCas: crash } });
  const request = { to: codeRelease, requestedBy: 'test', acceptWiderSitemap: widerSitemap.accept };
  await assert.rejects(crashing.rollbackCode(request), /simulated crash/);
  crashing.close();
  const { operations } = await (await reopened(t, site, { liveUrl: 'https://other.example.com' })).publisher.recover();
  assert.deepEqual(
    operations.map(({ kind, state }) => [kind, state]),
    [['rollback_code', 'committed']],
  );
  assert.deepEqual((await liveSitemap(site.store)).urls, urls('/a', '/b'), 'with the address of its start');
});

test('a migration builds the sitemap of the pages it brings', async (t) => {
  const { store, publisher, plain, write, release } = await sitemapSite(t);
  const { codeRelease } = committed(await release());
  committed(await publisher.rollbackCode({ to: plain, requestedBy: 'test' }));
  await write('b', { path: '/moved' });
  const prepared = await publisher.prepareMigration({ codeRelease, requestedBy: 'test' });
  assert.equal(prepared.state, 'done', JSON.stringify(prepared));
  committed(
    await publisher.commitMigration({ preview: prepared.siteRelease, sourceRevision: REVISION, requestedBy: 'test' }),
  );
  const { urls: listed } = await liveSitemap(store);
  const own = urls('/a', '/b', '/moved');
  assert.deepEqual(
    listed.filter((url) => own.includes(url)),
    urls('/a', '/moved'),
  );
});

test('a move of the storage copies the files as objects that never change', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  for (const key of [sitemapKey(digest), sitemapManifestKey(digest)]) {
    assert.equal(isMovedKey(key), true, key);
    assert.equal(isMutableKey(key), false, key);
  }
});
