// The sitemap of site.yaml when more than the pages changes: the live address, also in a race; what a rollback was
// agreed to; damaged code; and files that are gone when an interrupted operation is recovered.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, test } from 'node:test';

import { sitemapKey } from '@foliwake/release-formats/indexes';
import { SITE_FILE } from '@foliwake/release-formats/site-config';
import { sitemapManifestKey } from '@foliwake/release-formats/sitemap-files';
import { codeFileKey } from '../../dist/publish/records.js';
import { purgeSitemap } from '../../dist/publish/sitemap-purge.js';
import { createMemoryStore } from '../../dist/store/memory.js';
import { cleanupAll, live, makeWorkspace, open, readJson, writeContent } from './helpers.js';
import { ASKS, REVISION, liveSitemap, losingStore, page, sitemapSite, storeCode } from './sitemap-site.js';

after(cleanupAll);

const OLD = 'https://www.example.com';
const NEW = 'https://new.example.com';
const OPEN = 'version: 1\nallow: ["/**"]\n';
const HIDDEN = 'robots: noindex\n';

const committed = (result) => {
  assert.ok(['committed', 'done'].includes(result.state), JSON.stringify(result));
  return result;
};

/** The state directory of the site opened again, with the scope of every commit it sends. */
async function reopened(t, { ws, store }, options = {}) {
  const scopes = [];
  const hooks = { beforeCas: (intent) => scopes.push(intent.invalidation.all_html), ...options.hooks };
  const publisher = await open(ws, store, { liveUrl: NEW, ...options, hooks });
  t.after(() => publisher.close());
  return { publisher, scopes, publish: (...pages) => publisher.publish({ pages, requestedBy: 'test' }) };
}

/** Another publisher of the same site, with a state of its own. */
async function otherPublisher(t, store, liveUrl) {
  const ws = await makeWorkspace();
  const publisher = await open(ws, store, { liveUrl, dbPath: path.join(ws, '.foliwake', 'other.sqlite') });
  t.after(() => publisher.close());
  return { ws, publisher };
}

/** Runs `meanwhile` right before the next commit is sent, once. */
function racing() {
  const race = { meanwhile: null };
  race.beforeCas = async () => {
    const run = race.meanwhile;
    race.meanwhile = null;
    if (run) await run();
  };
  return race;
}

test('the address of a site that asks is kept without files too: a change of it is a release and refreshes all HTML', async (t) => {
  const site = await sitemapSite(t);
  committed(await site.release());
  const same = await reopened(t, site, { liveUrl: OLD });
  await site.write('a', { more: HIDDEN });
  await site.write('b', { more: HIDDEN });
  committed(await same.publish('a', 'b'));
  assert.equal(await liveSitemap(site.store), null);
  const none = { origin: OLD, target: '/sitemap.xml', parts: 0, urls: 0 };
  assert.deepEqual((await live(site.store)).sr.sitemap_files, none);
  assert.deepEqual(same.scopes, [false], 'the last page that leaves is no change of the address');

  const moved = await reopened(t, site);
  committed(await moved.publish('a'));
  assert.deepEqual((await live(site.store)).sr.sitemap_files, { ...none, origin: NEW });
  assert.deepEqual(moved.scopes, [true]);
  assert.equal((await moved.publish('a')).state, 'noop');
});

test('a new address is not lost when another publisher with the old one wins the race', async (t) => {
  const site = await sitemapSite(t);
  const { codeRelease } = committed(await site.release());
  const other = await otherPublisher(t, site.store, OLD);
  await writeContent(other.ws, 'c.md', page('c'));
  const race = racing();
  const moved = await reopened(t, site, { hooks: { beforeCas: race.beforeCas } });
  const promote = (more) =>
    moved.publisher.promoteCode({ codeRelease, sourceRevision: REVISION, requestedBy: 'test', ...more });

  race.meanwhile = async () => committed(await other.publisher.publish({ pages: ['c'], requestedBy: 'test' }));
  committed(await promote());
  assert.deepEqual((await liveSitemap(site.store)).urls, [`${NEW}/a`, `${NEW}/b`, `${NEW}/c`]);

  committed(await other.publisher.unpublish({ pages: ['c'], requestedBy: 'test' }));
  await site.write('a', { text: 'changed by both' });
  await writeContent(other.ws, 'a.md', page('a', { text: 'changed by both' }));
  race.meanwhile = async () => committed(await other.publisher.publish({ pages: ['a'], requestedBy: 'test' }));
  committed(await moved.publish('a'));
  assert.deepEqual((await liveSitemap(site.store)).urls, [`${NEW}/a`, `${NEW}/b`], 'the pages were live already');
});

test('the same deployment again brings a new address, and an older one is still refused', async (t) => {
  const site = await sitemapSite(t);
  const codeRelease = await storeCode(site.store, site.plain, { [SITE_FILE]: ASKS });
  const request = { codeRelease, sourceRevision: REVISION, requestedBy: 'test' };
  committed(await site.publisher.promoteCode({ ...request, sequence: 7 }));
  const moved = await reopened(t, site);
  assert.equal((await moved.publisher.promoteCode({ ...request, sequence: 6 })).state, 'superseded');
  committed(await moved.publisher.promoteCode({ ...request, sequence: 7 }));
  assert.equal((await liveSitemap(site.store)).entry.origin, NEW);
  assert.equal((await live(site.store)).sr.code_sequence, 7);
  assert.equal((await moved.publisher.promoteCode({ ...request, sequence: 7 })).state, 'noop');
});

test('a rollback asks for every page when the files of live are for an address the site has no more', async (t) => {
  const site = await sitemapSite(t);
  committed(await site.release());
  const first = (await live(site.store)).ref.site_release;
  await site.write('c');
  committed(await site.publish('c'));
  const moved = await reopened(t, site);
  const refused = await moved.publisher.rollback({ to: first, requestedBy: 'test' });
  assert.deepEqual([refused.code, refused.widerSitemap?.examples], ['SITEMAP_WIDER', ['/a', '/b']]);
  const yes = { acceptWiderSitemap: refused.widerSitemap.accept };
  committed(await moved.publisher.rollback({ to: first, requestedBy: 'test', ...yes }));
  assert.deepEqual((await liveSitemap(site.store)).urls, [`${NEW}/a`, `${NEW}/b`], 'built again, not copied');
});

test('a yes to one rollback is none to another that has the same addresses for other pages', async (t) => {
  const { store, publisher, write, publish, release } = await sitemapSite(t);
  committed(await release());
  const one = (await live(store)).ref.site_release;
  await write('a', { path: '/b' });
  await write('b', { path: '/a' });
  committed(await publish('a', 'b'));
  const other = (await live(store)).ref.site_release;
  const files = (await liveSitemap(store)).entry.manifest;
  await write('a', { path: '/away', more: HIDDEN });
  committed(await publish('a'));
  committed(await publisher.unpublish({ pages: ['b'], requestedBy: 'test' }));

  const back = (to, more) => publisher.rollback({ to, requestedBy: 'test', ...more });
  const [first, second] = [await back(one), await back(other)];
  assert.deepEqual(
    [first.widerSitemap.examples, second.widerSitemap.examples],
    [
      ['/a', '/b'],
      ['/a', '/b'],
    ],
  );
  const wrong = await back(other, { acceptWiderSitemap: first.widerSitemap.accept });
  assert.equal(wrong.code, 'SITEMAP_WIDER');
  committed(await back(other, { acceptWiderSitemap: second.widerSitemap.accept }));
  assert.equal((await liveSitemap(store)).entry.manifest, files);
});

test('damaged code of live does not hold up a rollback: it goes without a sitemap, says so, and the next brings it', async (t) => {
  for (const file of [SITE_FILE, 'access.yaml']) {
    const { store, gone } = losingStore(createMemoryStore());
    const site = await sitemapSite(t, { store });
    committed(await site.release({ [SITE_FILE]: ASKS, 'access.yaml': OPEN }));
    const healthy = (await live(store)).ref.site_release;
    const { codeRelease } = committed(
      await site.release({ [SITE_FILE]: `${ASKS}# later\n`, 'access.yaml': `${OPEN}# later\n` }),
    );
    gone.add(codeFileKey(codeRelease, file));
    const fresh = await reopened(t, site, { liveUrl: OLD });
    const done = committed(await fresh.publisher.rollback({ to: healthy, requestedBy: 'test' }));
    assert.match(done.message, /code that was live is damaged.*has no sitemap; the next publication/, file);
    assert.equal(await liveSitemap(store), null);
    const next = committed(await fresh.publish('a'));
    assert.doesNotMatch(next.message ?? '', /damaged/);
    assert.deepEqual((await liveSitemap(store)).urls, [`${OLD}/a`, `${OLD}/b`]);
  }
});

test('a rollback between codes without the line reads the settings of the target once, also in a new process', async (t) => {
  const site = await sitemapSite(t);
  const { codeRelease } = committed(await site.release({ [SITE_FILE]: 'version: 1\n' }));
  const first = (await live(site.store)).ref.site_release;
  committed(await site.publisher.rollbackCode({ to: site.plain, requestedBy: 'test' }));
  const fresh = await reopened(t, site, { liveUrl: OLD });
  const from = site.store.log.length;
  committed(await fresh.publisher.rollback({ to: first, requestedBy: 'test' }));
  const reads = site.store.log.slice(from).filter(([, key]) => key === codeFileKey(codeRelease, SITE_FILE));
  assert.equal(reads.length, 1);
});

test('a commit that is sent again names files that are all there', async (t) => {
  const { store, gone } = losingStore(createMemoryStore());
  const site = await sitemapSite(t, { store });
  committed(await site.release());
  const before = (await live(store)).ref;
  const intents = [];
  const crash = (intent) => {
    intents.push(intent);
    throw new Error('simulated crash');
  };
  const losses = [(manifest) => sitemapManifestKey(manifest), (_, { parts }) => sitemapKey(parts[0][1])];
  for (const lost of losses) {
    const crashing = await open(site.ws, store, { liveUrl: OLD, hooks: { beforeCas: crash } });
    await assert.rejects(crashing.unpublish({ pages: ['b'], requestedBy: 'test' }), /simulated crash/);
    crashing.close();
    const { sitemap_files: entry } = await readJson(store, `site-releases/${intents.at(-1).target.site_release}.json`);
    gone.clear();
    gone.add(lost(entry.manifest, await readJson(store, sitemapManifestKey(entry.manifest))));
    const { operations } = await (await reopened(t, site, { liveUrl: OLD })).publisher.recover();
    assert.deepEqual([operations[0].state, operations[0].code], ['failed', 'PUBLISH_INDEX_INVALID']);
    assert.equal((await live(store)).ref.site_release, before.site_release);
  }
});

test('the caches forget what an address answered before it was one of the sitemap, and nothing more', async (t) => {
  const site = await sitemapSite(t);
  const scopes = [];
  const record = ({ invalidation: { urls, all_mutable: isAll = false } }) => scopes.push({ urls, isAll });
  const { publisher, publish } = await reopened(t, site, { liveUrl: OLD, hooks: { beforeCas: record } });
  const codeRelease = await storeCode(site.store, site.plain, { [SITE_FILE]: ASKS });
  committed(await publisher.promoteCode({ codeRelease, sourceRevision: REVISION, requestedBy: 'test' }));
  assert.equal(scopes.at(-1).isAll, true, 'the first sitemap');

  await site.write('c');
  committed(await publish('c'));
  assert.deepEqual(scopes.at(-1), { urls: ['/c'], isAll: false }, 'the same parts');
  committed(await publisher.unpublish({ pages: ['a', 'b', 'c'], requestedBy: 'test' }));
  assert.deepEqual(scopes.at(-1), { urls: ['/a', '/b', '/c', '/sitemap-1.xml', '/sitemap.xml'], isAll: false });
  committed(await publish('a'));
  assert.deepEqual(scopes.at(-1), { urls: ['/a', '/sitemap-1.xml', '/sitemap.xml'], isAll: false });

  committed(await publisher.rollbackCode({ to: site.plain, requestedBy: 'test' }));
  assert.equal(scopes.at(-1).isAll, true, 'none any more');
  committed(await publish('b'));
  assert.deepEqual(scopes.at(-1), { urls: ['/b'], isAll: false }, 'a site that does not ask');
});

test('a sitemap at another place, and many parts at once, refresh everything that can change', () => {
  const entry = (more) => ({ manifest: 'sha256:x', origin: OLD, target: '/sitemap.xml', parts: 1, urls: 9, ...more });
  const purged = (before, after) => {
    const scope = { urls: ['/a'], all_html: false };
    purgeSitemap(scope, before, after);
    return [scope.urls, scope.all_mutable === true];
  };
  assert.deepEqual(purged(undefined, undefined), [['/a'], false]);
  assert.deepEqual(purged(entry(), entry({ urls: 10 })), [['/a'], false]);
  assert.deepEqual(purged(entry(), entry({ target: '/map.xml' })), [['/a'], true]);
  const more = ['/a', '/sitemap-2.xml', '/sitemap-3.xml', '/sitemap.xml'];
  assert.deepEqual(purged(entry(), entry({ parts: 3 })), [more, false]);
  assert.deepEqual(purged(entry({ parts: 3 }), entry()), [more, false], 'the parts that go');
  assert.deepEqual(purged(entry(), entry({ parts: 200 })), [['/a'], true]);
});
