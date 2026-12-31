// The sitemap of site.yaml when more than the pages changes: the live address, also in a race; a rollback, whose
// sitemap follows the rules that come back; an older engine in between; and files that are gone before the commit.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, test } from 'node:test';

import { isOpenPath, parseAccessConfig } from '@foliwake/release-formats/access';
import { sitemapKey } from '@foliwake/release-formats/indexes';
import { SITE_FILE } from '@foliwake/release-formats/site-config';
import { sitemapManifestKey } from '@foliwake/release-formats/sitemap-files';
import { codeFileKey, newSiteReleaseId, siteReleaseKey } from '../../dist/publish/records.js';
import { canonicalBytes, digestBytes } from '../../dist/shared/canonical.js';
import { purgeSitemap } from '../../dist/publish/sitemap-purge.js';
import { StoreError } from '../../dist/store/errors.js';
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
  const hooks = { beforeCas: (intent) => scopes.push(intent.invalidation?.all_html), ...options.hooks };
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

test('the live address is kept without files too, and a new one refreshes all HTML', async (t) => {
  const site = await sitemapSite(t);
  committed(await site.release());
  const same = await reopened(t, site, { liveUrl: OLD });
  await site.write('a', { more: HIDDEN });
  await site.write('b', { more: HIDDEN });
  committed(await same.publish('a', 'b'));
  assert.equal(await liveSitemap(site.store), null);
  const none = { origin: OLD, target: '/sitemap.xml', parts: 0, urls: 0, none: 'no-pages' };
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

/** What `store` was asked for since `from`: `get <key>`, for keys that `isWanted`. */
const asked = (store, from, isWanted) =>
  store.log
    .slice(from)
    .filter(([, key]) => isWanted(key))
    .map(([operation, key]) => `${operation} ${key}`);

test('a rollback between codes without the line asks once more for the settings, and finds a lost file', async (t) => {
  const { store, gone } = losingStore(createMemoryStore());
  const site = await sitemapSite(t, { store });
  const { codeRelease } = committed(await site.release({ [SITE_FILE]: 'version: 1\n' }));
  const first = (await live(store)).ref.site_release;
  committed(await site.publisher.rollbackCode({ to: site.plain, requestedBy: 'test' }));
  const settings = codeFileKey(codeRelease, SITE_FILE);
  const lose = () => void gone.add(settings);
  const losing = await reopened(t, site, { liveUrl: OLD, hooks: { afterPrepared: lose } });
  const refused = await losing.publisher.rollback({ to: first, requestedBy: 'test' });
  assert.deepEqual([refused.state, refused.code], ['failed', 'CODE_RELEASE_INVALID'], 'lost after it was prepared');
  gone.clear();
  const fresh = await reopened(t, site, { liveUrl: OLD });
  const from = store.log.length;
  committed(await fresh.publisher.rollback({ to: first, requestedBy: 'test' }));
  const reads = asked(store, from, (key) => key === settings);
  assert.deepEqual(reads, [`get ${settings}`, `get ${settings}`], 'to build with, and in the check of the code');
});

/** The pages of live that a stranger can open by the rules of live: what its sitemap must list, no more and no less. */
async function openPages(store) {
  const { sr, cr } = await live(store);
  const { files } = await readJson(store, `code-releases/${sr.code_release}.json`);
  const rules = (await store.get(codeFileKey(sr.code_release, 'access.yaml'))).body;
  assert.equal(digestBytes(rules), files['access.yaml']);
  const { config } = parseAccessConfig(rules);
  return Object.keys(cr.entries)
    .filter((route) => isOpenPath(config, route))
    .sort();
}

test('after either rollback the sitemap lists the pages that its rules open, whatever live closed since', async (t) => {
  const { store, publisher, release, write, publish } = await sitemapSite(t);
  const pagesListed = async () => ((await liveSitemap(store))?.urls ?? []).map((url) => url.slice(OLD.length));
  const { codeRelease } = committed(await release({ [SITE_FILE]: ASKS, 'access.yaml': `${OPEN}deny: ["/c"]\n` }));
  const first = (await live(store)).ref.site_release;
  const close = async () => {
    committed(await release({ [SITE_FILE]: ASKS, 'access.yaml': `${OPEN}deny: ["/b", "/c"]\n` }));
    assert.deepEqual(await pagesListed(), ['/a']);
    assert.deepEqual(await openPages(store), ['/a']);
  };
  await close();
  await write('c');
  committed(await publish('c'));
  committed(await publisher.rollbackCode({ to: codeRelease, requestedBy: 'test' }));
  assert.deepEqual(await pagesListed(), ['/a', '/b'], '/b opens again with these rules, /c stays closed');
  assert.deepEqual(await pagesListed(), await openPages(store));
  await close();
  committed(await publisher.rollback({ to: first, requestedBy: 'test' }));
  assert.deepEqual(await pagesListed(), ['/a', '/b']);
  assert.deepEqual(await pagesListed(), await openPages(store));
});

test('damaged settings of live do not hold up a rollback of the whole version', async (t) => {
  for (const file of [SITE_FILE, 'access.yaml']) {
    const { store, gone } = losingStore(createMemoryStore());
    const site = await sitemapSite(t, { store });
    committed(await site.release({ [SITE_FILE]: ASKS, 'access.yaml': OPEN }));
    const healthy = (await live(store)).ref.site_release;
    const later = { [SITE_FILE]: `${ASKS}# later\n`, 'access.yaml': `${OPEN}deny: ["/*.xml"]\n` };
    const { codeRelease } = committed(await site.release(later));
    gone.add(codeFileKey(codeRelease, file));
    const fresh = await reopened(t, site, { liveUrl: OLD });
    const done = committed(await fresh.publisher.rollback({ to: healthy, requestedBy: 'test' }));
    assert.doesNotMatch(done.message ?? '', /sitemap/);
    assert.deepEqual((await liveSitemap(store)).urls, [`${OLD}/a`, `${OLD}/b`], file);
  }
});

test('a sitemap that cannot be built refuses a publication, but no rollback, which says so', async (t) => {
  const site = await sitemapSite(t);
  const { codeRelease } = committed(await site.release());
  const first = (await live(site.store)).ref.site_release;
  committed(await site.publisher.rollbackCode({ to: site.plain, requestedBy: 'test' }));
  const liveUrl = `https://${'long.'.repeat(420)}example.com`;
  const far = await reopened(t, site, { liveUrl });
  for (const rollback of [
    () => far.publisher.rollback({ to: first, requestedBy: 'test' }),
    () => far.publisher.rollbackCode({ to: codeRelease, requestedBy: 'test' }),
  ]) {
    const done = committed(await rollback());
    assert.match(done.message, /has no sitemap\. .*at most 2047.*next publication tries again/);
    const { sr } = await live(site.store);
    const none = { origin: liveUrl, target: '/sitemap.xml', parts: 0, urls: 0, none: 'off' };
    assert.deepEqual(sr.sitemap_files, none, 'the address is kept beside the reason');
    assert.equal((await rollback()).state, 'noop', 'the same again');
    assert.equal((await far.publish('a')).code, 'PUBLISH_SITEMAP_LIMIT', 'the next publication tries, whatever it has');
    committed(await far.publisher.rollbackCode({ to: site.plain, requestedBy: 'test' }));
  }
});

/** Makes live the same pair as an engine would that knows no sitemap: a release without the field. */
async function releaseOfOlderEngine(store) {
  const { ref, sr } = await live(store);
  const { sitemap_files: _, ...record } = sr;
  const id = newSiteReleaseId();
  const release = { ...record, parent: ref.site_release };
  await store.putCreateOnly(siteReleaseKey(id), canonicalBytes(release), 'application/json');
  const { token } = await store.get('refs/live.json');
  const next = { ...ref, generation: ref.generation + 1, site_release: id };
  assert.equal((await store.putIfMatch('refs/live.json', canonicalBytes(next), token)).status, 'ok');
  return id;
}

test('a release that an older engine made gets its sitemap with the next one, and all HTML is refreshed', async (t) => {
  const site = await sitemapSite(t);
  const { codeRelease } = committed(await site.release());
  const { store } = site;
  await site.write('c');
  await site.publish('c');
  const toLive = (older) => ({ to: older, requestedBy: 'test' });
  const change = async ({ publish }) => (await site.write('a', { text: 'changed' }), publish('a'));
  const unpublish = ({ publisher }) => publisher.unpublish({ pages: ['c'], requestedBy: 'test' });
  for (const [what, run, listed] of [
    ['a publication', change, ['/a', '/b', '/c']],
    ['an unpublication', unpublish, ['/a', '/b']],
  ]) {
    const older = await releaseOfOlderEngine(store);
    const moved = await reopened(t, site);
    const code = { codeRelease, sourceRevision: REVISION, requestedBy: 'test' };
    assert.equal((await moved.publish('b')).state, 'noop');
    assert.equal((await moved.publisher.promoteCode(code)).state, 'noop');
    assert.equal((await moved.publisher.rollback(toLive(older))).state, 'noop');
    assert.equal(await liveSitemap(store), null, 'nothing was written');
    committed(await run(moved));
    const { entry, urls } = await liveSitemap(store);
    assert.equal(entry.origin, NEW, what);
    assert.deepEqual(
      urls,
      listed.map((path) => NEW + path),
      what,
    );
    assert.deepEqual(moved.scopes, [true], 'nobody knows which address the pages name');
  }
});

test('either rollback to what is live does nothing, and reads no settings, with a new address too', async (t) => {
  const { store, gone } = losingStore(createMemoryStore());
  const site = await sitemapSite(t, { store });
  for (const settings of [ASKS, 'version: 1\n']) {
    const { codeRelease } = committed(await site.release({ [SITE_FILE]: settings }));
    const before = (await live(store)).ref;
    gone.add(codeFileKey(codeRelease, SITE_FILE));
    const { publisher } = await reopened(t, site);
    const from = store.log.length;
    assert.equal((await publisher.rollback({ to: before.site_release, requestedBy: 'test' })).state, 'noop');
    assert.equal((await publisher.rollbackCode({ to: codeRelease, requestedBy: 'test' })).state, 'noop');
    const isOfCodeOrSitemap = (key) => key.startsWith('code/') || key.startsWith('sitemap');
    assert.deepEqual(asked(store, from, isOfCodeOrSitemap), []);
    assert.deepEqual((await live(store)).ref, before);
    gone.clear();
  }
});

test('the same migration again brings neither its pages nor a new address', async (t) => {
  const site = await sitemapSite(t);
  const codeRelease = await storeCode(site.store, site.plain, { [SITE_FILE]: ASKS });
  const migrate = async ({ publisher }) => {
    const { siteRelease: preview } = await publisher.prepareMigration({ codeRelease, requestedBy: 'test' });
    return publisher.commitMigration({ preview, sourceRevision: REVISION, sequence: 7, requestedBy: 'test' });
  };
  committed(await migrate(site));
  const before = (await live(site.store)).ref;
  await site.write('a', { text: 'reviewed with the second one' });
  assert.equal((await migrate(await reopened(t, site))).state, 'noop');
  assert.deepEqual((await live(site.store)).ref, before);
});

test('no reference is written for a release whose sitemap is not whole, first or sent again', async (t) => {
  const { store, gone } = losingStore(createMemoryStore());
  const site = await sitemapSite(t, { store });
  const { codeRelease } = committed(await site.release({ [SITE_FILE]: ASKS, 'access.yaml': OPEN }));
  const before = (await live(store)).ref;
  const losses = {
    'the manifest': (manifest) => sitemapManifestKey(manifest),
    'a part': (_, { parts }) => sitemapKey(parts[0][1]),
    'the rules': () => codeFileKey(codeRelease, 'access.yaml'),
  };
  for (const [what, lost] of Object.entries(losses)) {
    const lose = async ({ target }) => {
      const { sitemap_files: entry } = await readJson(store, siteReleaseKey(target.site_release));
      gone.add(lost(entry.manifest, await readJson(store, sitemapManifestKey(entry.manifest))));
    };
    const early = await reopened(t, site, { liveUrl: OLD, hooks: { afterPrepared: lose } });
    const refused = await early.publisher.unpublish({ pages: ['b'], requestedBy: 'test' });
    assert.deepEqual([refused.state, refused.code], ['failed', 'PUBLISH_INDEX_INVALID'], what);
    gone.clear();

    let prepared;
    const crash = (intent) => {
      prepared = intent;
      throw new Error('simulated crash');
    };
    const crashing = await open(site.ws, store, { liveUrl: OLD, hooks: { beforeCas: crash } });
    await assert.rejects(crashing.unpublish({ pages: ['b'], requestedBy: 'test' }), /simulated crash/);
    crashing.close();
    await lose(prepared);
    const { operations } = await (await reopened(t, site, { liveUrl: OLD })).publisher.recover();
    assert.deepEqual([operations[0].state, operations[0].code], ['failed', 'PUBLISH_INDEX_INVALID'], what);
    gone.clear();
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
  for (const parts of [50_001, -1, 1.5])
    assert.deepEqual(purged(entry({ parts }), entry()), [['/a'], true], `${parts}`);
});

/** `store`, where storing an object whose key `isRefused` fails. */
function refusingStore(store, isRefused) {
  const putCreateOnly = async (key, ...rest) => {
    if (isRefused(key)) throw new StoreError('unavailable', `no answer for ${key}`);
    return store.putCreateOnly(key, ...rest);
  };
  return { ...store, putCreateOnly };
}

/** A site whose live code asks for nothing, and both ways back to a release that did. */
async function siteBeforeRollback(t, store) {
  const site = await sitemapSite(t, { store });
  const { codeRelease } = committed(await site.release({ [SITE_FILE]: ASKS, 'access.yaml': OPEN }));
  const listed = (await live(store)).ref.site_release;
  const restore = async () =>
    void committed(await site.publisher.rollbackCode({ to: site.plain, requestedBy: 'test' }));
  await restore();
  const ways = {
    'the whole version': (publisher) => publisher.rollback({ to: listed, requestedBy: 'test' }),
    'the code alone': (publisher) => publisher.rollbackCode({ to: codeRelease, requestedBy: 'test' }),
  };
  return { ...site, codeRelease, restore, ways };
}

/** Live is the release a rollback asked for, without files, and `message` says why. */
async function assertLeftOut(store, codeRelease, { message }, why) {
  const { sr } = await live(store);
  assert.equal(sr.code_release, codeRelease);
  assert.deepEqual(sr.sitemap_files, { origin: OLD, target: '/sitemap.xml', parts: 0, urls: 0, none: 'off' });
  assert.match(message, why);
  assert.match(message, /has no sitemap\. .* The next publication tries again\./);
}

test('files that cannot be stored refuse a code release, but no rollback', async (t) => {
  let refused = null;
  const store = refusingStore(createMemoryStore(), (key) => refused !== null && key.startsWith(refused));
  const site = await siteBeforeRollback(t, store);
  const { publisher, codeRelease } = site;
  for (const prefix of ['sitemap-manifests/', 'sitemaps/']) {
    for (const rollback of Object.values(site.ways)) {
      refused = prefix;
      const release = { codeRelease, sourceRevision: REVISION, requestedBy: 'test' };
      assert.equal((await publisher.promoteCode(release)).code, 'PUBLISH_STORE_FAILED');
      await assertLeftOut(store, codeRelease, committed(await rollback(publisher)), /cannot be reached/);
      refused = null;
      committed(await site.publish('a'));
      assert.deepEqual((await liveSitemap(store)).urls, [`${OLD}/a`, `${OLD}/b`], 'the next publication');
      await site.restore();
    }
  }
});

test('a file lost after a rollback was prepared fails it, in recovery too; the next one goes through', async (t) => {
  const { store, gone } = losingStore(createMemoryStore());
  const site = await siteBeforeRollback(t, store);
  const before = (await live(store)).ref;
  const lost = {
    'the manifest': ({ sitemap_manifest: manifest }) => sitemapManifestKey(manifest),
    'the rules': () => codeFileKey(site.codeRelease, 'access.yaml'),
  };
  for (const [what, keyOf] of Object.entries(lost)) {
    for (const [way, rollback] of Object.entries(site.ways)) {
      const label = `${what}, ${way}`;
      const lose = (intent) => void gone.add(keyOf(intent));
      const early = await reopened(t, site, { liveUrl: OLD, hooks: { afterPrepared: lose } });
      const refused = await rollback(early.publisher);
      const isCode = what === 'the rules' && way === 'the whole version'; // its code is checked first
      const code = isCode ? 'CODE_RELEASE_INVALID' : 'PUBLISH_INDEX_INVALID';
      assert.deepEqual([refused.state, refused.code], ['failed', code], label);
      gone.clear();

      let sent;
      const crash = (intent) => {
        sent = intent;
        throw new Error('simulated crash');
      };
      const crashing = await open(site.ws, store, { liveUrl: OLD, hooks: { beforeCas: crash } });
      await assert.rejects(rollback(crashing), /simulated crash/);
      crashing.close();
      lose(sent);
      const recovering = await reopened(t, site, { liveUrl: OLD });
      const { operations } = await recovering.publisher.recover();
      assert.equal(operations[0].state, 'failed', label);
      const { ref } = await live(store);
      assert.deepEqual([ref.site_release, ref.generation], [before.site_release, before.generation], label);
      gone.clear();
      const late = await store.putIfMatch('refs/live.json', Buffer.from(sent.cas_body), sent.base.ref_token);
      assert.equal(late.status, 'precondition_failed', 'the first write cannot land any more');

      committed(await rollback(recovering.publisher));
      assert.deepEqual((await liveSitemap(store)).urls, [`${OLD}/a`, `${OLD}/b`], label);
      await site.restore();
      Object.assign(before, (await live(store)).ref);
    }
  }
});

test('code that is damaged refuses a rollback, whatever its sitemap needs', async (t) => {
  const { store, gone } = losingStore(createMemoryStore());
  const { publisher, codeRelease, ways } = await siteBeforeRollback(t, store);
  const before = (await live(store)).ref;
  for (const file of [SITE_FILE, 'access.yaml', 'styles/styles.css']) {
    gone.add(codeFileKey(codeRelease, file));
    for (const [way, rollback] of Object.entries(ways)) {
      const isPlanned = file === 'access.yaml' && way === 'the whole version'; // read before the check of the code
      const code = isPlanned ? 'PUBLISH_INDEX_INVALID' : 'CODE_RELEASE_INVALID';
      assert.equal((await rollback(publisher)).code, code, `${file}, ${way}`);
    }
    gone.clear();
  }
  assert.deepEqual((await live(store)).ref, before);
});

test('lost rules fail a rollback: before the sitemap is planned, and when the release goes without one', async (t) => {
  const { store: inner, gone } = losingStore(createMemoryStore());
  const lost = { after: null, isFull: false };
  const store = refusingStore(inner, (key) => lost.isFull && key.startsWith('sitemap'));
  const get = async (key, ...rest) => {
    const found = await inner.get(key, ...rest);
    if (key === lost.after) gone.add(key); // there when the code is verified, and never again
    return found;
  };
  const site = await siteBeforeRollback(t, { ...store, get });
  const before = (await live(inner)).ref;
  const access = codeFileKey(site.codeRelease, 'access.yaml');

  lost.after = access;
  const early = await site.ways['the code alone'](site.publisher);
  assert.deepEqual([early.state, early.code], ['failed', 'PUBLISH_INDEX_INVALID']);
  assert.match(early.message, /access\.yaml is listed by the code release and missing/);
  lost.after = null;
  gone.clear();

  lost.isFull = true;
  const lose = () => void gone.add(access);
  const late = await reopened(
    t,
    { ...site, store: { ...store, get } },
    { liveUrl: OLD, hooks: { afterPrepared: lose } },
  );
  for (const [way, code] of [
    ['the whole version', 'CODE_RELEASE_INVALID'],
    ['the code alone', 'PUBLISH_INDEX_INVALID'],
  ]) {
    const refused = await site.ways[way](late.publisher);
    assert.deepEqual([refused.state, refused.code], ['failed', code], way);
    gone.clear();
  }
  assert.deepEqual((await live(inner)).ref, before);
});
