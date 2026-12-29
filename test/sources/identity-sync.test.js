// Page identity through sync, the content root and the page ledger (fix
// rounds 1 and 2): write-ahead reservation, never-freed ledger rows,
// verification against the store's rollback-reachable releases, ownership
// acceptance, upstream binding, the lost-database guard, concurrency and
// crash cases. Includes the re-review's repro scenarios (idtheft2.mjs,
// single.mjs) as tests.
import assert from 'node:assert/strict';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { checkSourceConnection, syncSource } from '../../dist/sources/coordinator.js';
import { acceptOwnership, readIdentityFile, verifyIdentity } from '../../dist/sources/identity.js';
import { readSelection, resolveContentRoot, withStateLease } from '../../dist/sources/snapshots.js';
import { NO_PUBLISHED, installPlugins, makeFolder, makeSite, markPublisherHistory, pagesReader, registryOf, removeDir, tempDir, writeFixturePages, writePage } from './helpers.js';

const TOKEN = 'identity-token-value';
const env = { DOCS_TOKEN: TOKEN };
let deployment;
let registry;
const dirs = [];
before(async () => {
  deployment = await tempDir('identity-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(() => Promise.all([deployment, ...dirs].map(removeDir)));
async function siteDir() {
  const dir = await tempDir('identity');
  dirs.push(dir);
  return dir;
}
const docsSource = (extra = {}) => ({ id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], settings: { file: './up/pages.json' }, credentials: { token: 'DOCS_TOKEN' }, ...extra });
const local = (id, owns, root = `./${id}`) => ({ id, plugin: 'local-markdown', owns, settings: { root } });
const pin = async (site, publishedPages, persistIdentity = true) => {
  const root = await resolveContentRoot(site, { registry, persistIdentity, publishedPages });
  await root.dispose();
  return root;
};
const bindings = async (site) => (await readIdentityFile(site.dbPath, site.id)).bindings.map((b) => [b.source, b.native_id, b.page_id, b.basis]).sort();

describe('identity: the re-review scenarios', () => {
  test('sync-first theft (idtheft2): a remote native id equal to a live id never takes it, in either order', async () => {
    for (const order of [['docs', 'content'], ['content', 'docs']]) {
      const dir = await siteDir();
      await makeFolder(path.join(dir, 'content'), [{ file: 'intro.md', id: 'intro', pagePath: '/intro', title: 'I' }, { file: 'index.md', id: 'home', pagePath: '/', title: 'H' }]);
      await writeFixturePages(path.join(dir, 'up'), { revision: 'r1', token: TOKEN, items: [{ nativeId: 'intro', path: '/docs/intro', title: 'D', body: 'x' }] });
      const site = makeSite({ dir, registry, sources: [local('content', ['=/', '/intro']), docsSource()] });
      await markPublisherHistory(site.dbPath);
      const live = pagesReader([{ page_id: 'intro', path: '/intro' }, { page_id: 'home', path: '/' }]);
      for (const id of order) assert.ok((await syncSource(site, id, { registry, env, publishedPages: live })).accepted, id);
      await pin(site, live);
      const rows = await bindings(site);
      assert.deepEqual(rows.filter((r) => r[0] === 'content'), [['content', 'home', 'home', 'adopted-live'], ['content', 'intro', 'intro', 'adopted-live']], order.join('>'));
      assert.match(rows.find((r) => r[0] === 'docs')[2], /^intro-[0-9a-f]{12}$/);
    }
  });

  test('local/local in both orders (idtheft2): the path owner keeps the live id', async () => {
    const results = [];
    for (const first of ['docs', 'content']) {
      const dir = await siteDir();
      await makeFolder(path.join(dir, 'content'), [{ file: 'intro.md', id: 'intro', pagePath: '/intro', title: 'I' }]);
      await makeFolder(path.join(dir, 'docs'), [{ file: 'intro.md', id: 'intro', pagePath: '/docs/intro', title: 'D' }]);
      const site = makeSite({ dir, registry, sources: [local('content', ['=/', '/intro']), local('docs', ['/docs'])] });
      await markPublisherHistory(site.dbPath);
      const live = pagesReader([{ page_id: 'intro', path: '/intro' }]);
      assert.ok((await syncSource(site, first, { registry, publishedPages: live })).accepted);
      await pin(site, live);
      results.push(await bindings(site));
    }
    assert.deepEqual(results[0], results[1]);
    assert.deepEqual(results[0].find((r) => r[0] === 'content'), ['content', 'intro', 'intro', 'adopted-live']);
  });

  test('unpublish then rollback (idtheft2): a reserved id is never freed and never given to another source', async () => {
    const dir = await siteDir();
    await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'H' }]);
    await makeFolder(path.join(dir, 'blog'), []);
    const site = makeSite({ dir, registry, sources: [local('content', ['=/', '/news']), local('blog', ['/blog'])] });
    await markPublisherHistory(site.dbPath);
    const gen1 = pagesReader([{ page_id: 'home', path: '/', generation: 1 }, { page_id: 'news', path: '/blog/news', generation: 1 }]);
    // gen 2: news unpublished — the chain still holds gen 1, so a rollback can bring it back.
    const gen2 = pagesReader([{ page_id: 'home', path: '/', generation: 2 }, { page_id: 'news', path: '/blog/news', generation: 1, current: false }]);
    await pin(site, gen1);
    await writePage(path.join(dir, 'content'), 'news.md', { id: 'news', pagePath: '/news', title: 'Content news' });
    await assert.rejects(pin(site, gen2), (e) => e.code === 'SOURCE_ID_CONFLICT' && /published at \/blog\/news, which source "blog" owns/.test(e.message), 'the unpublished id stays reserved: content is blocked, nothing is renamed');
    assert.equal((await bindings(site)).some((r) => r[1] === 'news'), false);
    await writePage(path.join(dir, 'content'), 'news.md', { id: 'content-news', pagePath: '/news', title: 'Content news' });
    await pin(site, gen2);
    await writePage(path.join(dir, 'blog'), 'news.md', { id: 'news', pagePath: '/blog/news', title: 'Blog news' });
    const gen3 = pagesReader([{ page_id: 'home', path: '/', generation: 3 }, { page_id: 'news', path: '/blog/news', generation: 3 }]);
    await assert.rejects(pin(site, gen3), (e) => e.code === 'SOURCE_OWNERSHIP_UNACCEPTED', 'blog must accept the legacy page explicitly');
    await withStateLease(site, 'test accept', () => new Date(), async (db) => {
      verifyIdentity(db, site.id, await gen3(), () => new Date(), site.sources);
      assert.deepEqual(acceptOwnership(db, site.id, { toSource: 'blog', ownership: site.sources[1].ownership, otherSources: site.sources, acceptedBy: 'test', now: () => new Date() }).accepted, ['news']);
    });
    await pin(site, gen3);
    assert.deepEqual((await bindings(site)).find((r) => r[0] === 'blog'), ['blog', 'news', 'news', 'accepted']);
    const ledger = (await readIdentityFile(site.dbPath, site.id)).ledger;
    assert.equal(ledger.find((r) => r.page_id === 'news').owner, 'blog');
    assert.equal(ledger.find((r) => r.page_id === 'content-news').owner, 'content');
  });

  test('stale fallback (idtheft2): store unreachable or an older copy → no new binding from a remembered list', async () => {
    const dir = await siteDir();
    await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'H' }]);
    await makeFolder(path.join(dir, 'blog'), []);
    const site = makeSite({ dir, registry, sources: [local('content', ['=/', '/faq']), local('blog', ['/blog'])] });
    await markPublisherHistory(site.dbPath);
    await pin(site, pagesReader([{ page_id: 'home', path: '/', generation: 5 }]));
    await writePage(path.join(dir, 'content'), 'faq.md', { id: 'faq', pagePath: '/faq', title: 'F' });
    await assert.rejects(pin(site, async () => { throw new Error('store down'); }), (e) => e.code === 'SOURCE_IDENTITY_UNVERIFIED');
    await assert.rejects(pin(site, async () => null), (e) => e.code === 'SOURCE_IDENTITY_UNVERIFIED');
    await assert.rejects(pin(site, pagesReader([{ page_id: 'home', path: '/', generation: 4 }])), (e) => e.code === 'SOURCE_IDENTITY_UNVERIFIED', 'an older copy than the verified generation');
    assert.equal((await bindings(site)).some((r) => r[1] === 'faq'), false);
    // Pages already bound need no store: offline republish works.
    await rm(path.join(dir, 'content', 'faq.md'));
    await pin(site, async () => null);
  });

  test('a single non-legacy source owning / (single.mjs) never takes live ids without explicit acceptance', async () => {
    const dir = await siteDir();
    await writeFixturePages(path.join(dir, 'up'), { revision: 'r1', token: TOKEN, items: [{ nativeId: 'intro', path: '/intro', title: 'I', body: 'x' }] });
    const site = makeSite({ dir, registry, sources: [{ id: 'git', plugin: 'fixture-pages', owns: ['/'], settings: { file: './up/pages.json' }, credentials: { token: 'DOCS_TOKEN' } }] });
    await markPublisherHistory(site.dbPath);
    let consulted = 0;
    const live = async (stopAt) => (consulted++, pagesReader([{ page_id: 'intro', path: '/intro', generation: 3 }])(stopAt));
    const blocked = await syncSource(site, 'git', { registry, env, publishedPages: live });
    assert.ok(consulted > 0, 'the store is consulted');
    assert.equal(blocked.status, 'rejected');
    assert.equal(blocked.code, 'SOURCE_OWNERSHIP_UNACCEPTED');
    assert.match(blocked.message + JSON.stringify(blocked.diagnostics), /source adopt-pages git/);
    assert.equal(await readSelection(site, 'git'), null, 'nothing renamed, nothing selected');
    await withStateLease(site, 'test accept', () => new Date(), async (db) => {
      verifyIdentity(db, site.id, await live({ live: null, preview: null }), () => new Date(), site.sources);
      acceptOwnership(db, site.id, { toSource: 'git', ownership: site.sources[0].ownership, otherSources: site.sources, acceptedBy: 'test', now: () => new Date() });
    });
    const accepted = await syncSource(site, 'git', { registry, env, publishedPages: live });
    assert.equal(accepted.status, 'selected', accepted.message);
    assert.equal(accepted.items[0].page_id, 'intro');
  });
});

describe('identity: ledger, concurrency and crashes', () => {
  test('backfill covers every rollback-reachable release; later reads are incremental from the verified heads', async () => {
    const dir = await siteDir();
    await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'H' }]);
    await makeFolder(path.join(dir, 'blog'), [{ file: 'old.md', id: 'old', pagePath: '/blog/old', title: 'Old' }]);
    const site = makeSite({ dir, registry, sources: [local('content', ['=/']), local('blog', ['/blog'])] });
    await markPublisherHistory(site.dbPath);
    const stops = [];
    const reader = async (stopAt) => {
      stops.push(stopAt);
      // `old` lives only in an older release of the chain (a rollback target).
      return pagesReader([{ page_id: 'home', path: '/', generation: 9 }, { page_id: 'old', path: '/blog/old', generation: 9, current: false }])(stopAt);
    };
    await assert.rejects(pin(site, reader), (e) => e.code === 'SOURCE_OWNERSHIP_UNACCEPTED');
    assert.deepEqual(stops[0], { live: null, preview: null }, 'the first read walks the whole chain');
    const state = await readIdentityFile(site.dbPath, site.id);
    assert.notEqual(state.backfilledAt, null, 'the verification is recorded even when the decision is refused');
    assert.equal(state.bindings.length, 0, 'but nothing is bound');
    await writePage(path.join(dir, 'blog'), 'old.md', { id: 'fresh', pagePath: '/blog/fresh', title: 'Fresh' });
    await pin(site, reader);
    const after1 = await readIdentityFile(site.dbPath, site.id);
    assert.ok(after1.ledger.some((r) => r.page_id === 'old' && r.state === 'observed'));
    assert.deepEqual(stops.at(-1), { live: 'sr_live_9', preview: null }, 'later reads are incremental from the verified head');
  });

  test('a lost or replaced state database is refused (SOURCE_STATE_MISSING); delivery is not involved', async () => {
    const dir = await siteDir();
    await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'H' }]);
    await makeFolder(path.join(dir, 'blog'), [{ file: 'a.md', id: 'a', pagePath: '/blog/a', title: 'A' }]);
    const site = makeSite({ dir, registry, sources: [local('content', ['=/']), local('blog', ['/blog'])] });
    const live = pagesReader([{ page_id: 'home', path: '/' }]);
    await assert.rejects(pin(site, live), (e) => e.code === 'SOURCE_STATE_MISSING' && /Restore the site's state database from backup/.test(e.message));
    const sync = await syncSource(site, 'blog', { registry, publishedPages: live });
    assert.equal(sync.code, 'SOURCE_STATE_MISSING');
    // Nothing published yet (a fresh site): not a lost database.
    await pin(site, NO_PUBLISHED);
  });

  test('crash after the write-ahead reservation, before any store write: the id stays reserved across restarts', async () => {
    const dir = await siteDir();
    await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'H' }, { file: 'x.md', id: 'x', pagePath: '/x', title: 'X' }]);
    await makeFolder(path.join(dir, 'guides'), []);
    const site = makeSite({ dir, registry, sources: [local('content', ['=/', '/x']), local('guides', ['/guides'])] });
    await pin(site, NO_PUBLISHED); // reserved (bound) — then the process "crashes": no publish happens
    const ledger = (await readIdentityFile(site.dbPath, site.id)).ledger;
    assert.deepEqual(ledger.find((r) => r.page_id === 'x'), { ...ledger.find((r) => r.page_id === 'x'), owner: 'content', state: 'bound' });
    // Restart: another source with the same native id never gets it.
    await writePage(path.join(dir, 'guides'), 'x.md', { id: 'x', pagePath: '/guides/x', title: 'GX' });
    await pin(site, NO_PUBLISHED);
    assert.match((await bindings(site)).find((r) => r[0] === 'guides')[2], /^x-[0-9a-f]{12}$/);
    // Crash after the store commit, before anything marked it published: the next verify does.
    await pin(site, pagesReader([{ page_id: 'x', path: '/x', generation: 1 }, { page_id: 'home', path: '/', generation: 1 }]));
    assert.equal((await readIdentityFile(site.dbPath, site.id)).ledger.find((r) => r.page_id === 'x').state, 'published');
  });

  test('sync ↔ preview: a pin that takes the sync’s id meanwhile makes the sync fail (never reassigned)', async () => {
    const dir = await siteDir();
    await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'H' }]);
    await writeFixturePages(path.join(dir, 'up'), { revision: 'r1', token: TOKEN, items: [{ nativeId: 'n', path: '/docs/n', title: 'N', body: 'x' }] });
    const site = makeSite({ dir, registry, sources: [local('content', ['=/', '/c']), docsSource()] });
    const { namespacedPageId } = await import('../../dist/sources/identity.js');
    const target = namespacedPageId('docs', 'n');
    const result = await syncSource(site, 'docs', {
      registry,
      env,
      publishedPages: NO_PUBLISHED,
      hooks: {
        beforeSelect: async () => {
          // Another job binds a content page whose id happens to be that id.
          await writePage(path.join(dir, 'content'), 'c.md', { id: target, pagePath: '/c', title: 'C' });
          assert.ok((await syncSource(site, 'content', { registry, publishedPages: NO_PUBLISHED })).accepted);
        },
      },
    });
    assert.equal(result.status, 'failed');
    assert.match(result.message, /identities changed while this sync was running/);
    assert.deepEqual((await bindings(site)).filter((r) => r[2] === target), [['content', target, target, 'primary']]);
  });

  test('publish ↔ publish: concurrent pins agree; a sync during a publish sees its reservations', async () => {
    const dir = await siteDir();
    await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'H' }]);
    await makeFolder(path.join(dir, 'guides'), [{ file: 'g.md', id: 'g', pagePath: '/guides/g', title: 'G' }]);
    const site = makeSite({ dir, registry, sources: [local('content', ['=/']), local('guides', ['/guides'])] });
    await Promise.all([pin(site, NO_PUBLISHED), pin(site, NO_PUBLISHED), pin(site, NO_PUBLISHED)]);
    const rows = await bindings(site);
    assert.equal(rows.length, 2);
    const sync = await syncSource(site, 'guides', { registry, publishedPages: NO_PUBLISHED });
    assert.equal(sync.items[0].page_id, rows.find((r) => r[0] === 'guides')[2]);
  });

  test('move then reuse (move.mjs): only the selected pages are checked; x first, then y; z independently', async () => {
    const { refusePublishedPathClashes } = await import('../../dist/sources/snapshots.js');
    const dir = await siteDir();
    await makeFolder(path.join(dir, 'content'), [{ file: 'x.md', id: 'x', pagePath: '/a', title: 'X' }, { file: 'z.md', id: 'z', pagePath: '/z', title: 'Z' }]);
    await makeFolder(path.join(dir, 'blog'), []);
    const site = makeSite({ dir, registry, sources: [local('content', ['=/', '/a', '/b', '/z']), local('blog', ['/blog'])] });
    await markPublisherHistory(site.dbPath);
    const live = pagesReader([{ page_id: 'x', path: '/a' }, { page_id: 'z', path: '/z' }]);
    await pin(site, live);
    await writePage(path.join(dir, 'content'), 'x.md', { id: 'x', pagePath: '/b', title: 'X moved' });
    await writePage(path.join(dir, 'content'), 'y.md', { id: 'y', pagePath: '/a', title: 'Y' });
    await writePage(path.join(dir, 'content'), 'z.md', { id: 'z', pagePath: '/z', title: 'Z edited' });
    const content = await resolveContentRoot(site, { registry, persistIdentity: true, publishedPages: live });
    try {
      refusePublishedPathClashes(content, ['z'], 'live'); // an unrelated update is never blocked
      refusePublishedPathClashes(content, ['x'], 'live'); // the move first
      refusePublishedPathClashes(content, ['x', 'y'], 'live'); // or both together
      assert.throws(() => refusePublishedPathClashes(content, ['y'], 'live'), (e) => e.code === 'SOURCE_PUBLISHED_PATH_CONFLICT' && /publish x first \(or both together\), then y\. No content change is needed/.test(e.message));
      refusePublishedPathClashes(content, null, 'live'); // every page together: x leaves /a in the same publication
    } finally {
      await content.dispose();
    }
    // After x's move is published, y passes.
    const moved = await resolveContentRoot(site, { registry, persistIdentity: true, publishedPages: pagesReader([{ page_id: 'x', path: '/b', generation: 2 }, { page_id: 'z', path: '/z', generation: 2 }]) });
    try {
      refusePublishedPathClashes(moved, ['y'], 'live');
      assert.deepEqual((await bindings(site)).map((r) => r[2]), ['x', 'y', 'z'], 'no id changed');
    } finally {
      await moved.dispose();
    }
  });

  test('a remote snapshot with a pending move and reuse is still selected (the check is per publication)', async () => {
    const dir = await siteDir();
    const file = await writeFixturePages(path.join(dir, 'up'), { revision: 'r1', token: TOKEN, items: [{ nativeId: 'x', path: '/docs/a', title: 'X', body: 'x' }] });
    const site = makeSite({ dir, registry, sources: [docsSource()] });
    const first = await syncSource(site, 'docs', { registry, env, publishedPages: NO_PUBLISHED });
    const xId = first.items[0].page_id;
    await writeFile(file, JSON.stringify({ revision: 'r2', token: TOKEN, items: [{ nativeId: 'x', path: '/docs/b', title: 'X', body: 'x' }, { nativeId: 'y', path: '/docs/a', title: 'Y', body: 'y' }] }));
    await markPublisherHistory(site.dbPath);
    const result = await syncSource(site, 'docs', { registry, env, publishedPages: pagesReader([{ page_id: xId, path: '/docs/a' }]) });
    assert.equal(result.status, 'selected', result.message);
  });
});

describe('identity: bound sources, bindings and the local folder', () => {
  test('a crash between the binding commit and the selection keeps the bindings; the next sync selects with the same ids', async () => {
    const dir = await siteDir();
    await writeFixturePages(path.join(dir, 'up'), { revision: 'r1', token: TOKEN, items: [{ nativeId: 'doc:1', path: '/docs/one', title: 'One', body: 'x' }] });
    const site = makeSite({ dir, sources: [docsSource()], registry });
    await assert.rejects(syncSource(site, 'docs', { registry, env, publishedPages: NO_PUBLISHED, hooks: { afterBindings: () => { throw new Error('crash'); } } }), /crash/);
    const bound = (await readIdentityFile(site.dbPath, site.id)).bindings;
    assert.equal(bound.length, 1);
    assert.equal(await readSelection(site, 'docs'), null);
    const next = await syncSource(site, 'docs', { registry, env, publishedPages: NO_PUBLISHED });
    assert.equal(next.status, 'selected');
    assert.equal(next.items[0].page_id, bound[0].page_id);
  });

  test('renaming a bound source or swapping its plugin is refused; displayName may change', async () => {
    const dir = await siteDir();
    await writeFixturePages(path.join(dir, 'up'), { revision: 'r1', token: TOKEN, items: [{ nativeId: 'x', path: '/docs/x', title: 'X', body: 'x' }] });
    const site = makeSite({ dir, sources: [docsSource()], registry });
    assert.equal((await syncSource(site, 'docs', { registry, env, publishedPages: NO_PUBLISHED })).status, 'selected');
    const renamed = makeSite({ dir, sources: [{ ...docsSource(), id: 'documents' }], registry });
    assert.equal((await syncSource(renamed, 'documents', { registry, env, publishedPages: NO_PUBLISHED })).code, 'SOURCE_BOUND_ID_REMOVED');
    await assert.rejects(resolveContentRoot(renamed, { registry, persistIdentity: false, publishedPages: NO_PUBLISHED }), (e) => e.code === 'SOURCE_BOUND_ID_REMOVED');
    const swapped = makeSite({ dir, sources: [{ id: 'docs', plugin: 'fixture-failing', owns: ['/docs'], settings: { mode: 'ok', prefix: '/docs' } }], registry });
    assert.equal((await syncSource(swapped, 'docs', { registry, publishedPages: NO_PUBLISHED })).code, 'SOURCE_BOUND_PLUGIN_CHANGED');
    const relabeled = makeSite({ dir, sources: [docsSource({ displayName: 'Documentation' })], registry });
    assert.ok((await syncSource(relabeled, 'docs', { registry, env, publishedPages: NO_PUBLISHED })).accepted);
  });

  test('upstream binding: a different upstream blocks sync (selection kept); a connection check never changes it', async () => {
    const dir = await siteDir();
    const file = await writeFixturePages(path.join(dir, 'up'), { revision: 'r1', token: TOKEN, collection: 'one', items: [{ nativeId: 'x', path: '/docs/x', title: 'X', body: 'x' }] });
    const site = makeSite({ dir, sources: [docsSource()], registry });
    const first = await syncSource(site, 'docs', { registry, env, publishedPages: NO_PUBLISHED });
    assert.equal(first.binding, 'pages:one');
    await writeFile(file, JSON.stringify({ revision: 'r2', token: TOKEN, collection: 'two', items: [{ nativeId: 'x', path: '/docs/x', title: 'X', body: 'y' }] }));
    const check = await checkSourceConnection(site, 'docs', { registry, env, scratchDir: dir });
    assert.equal(check.binding, 'pages:two');
    const moved = await syncSource(site, 'docs', { registry, env, publishedPages: NO_PUBLISHED });
    assert.equal(moved.code, 'SOURCE_BINDING_CHANGED');
    assert.equal((await readSelection(site, 'docs')).snapshot, first.snapshot);
    assert.equal((await readIdentityFile(site.dbPath, site.id)).sourceIds[0].binding, 'pages:one');
  });

  test('local Markdown has binding null: moving its folder (settings.root) keeps every id and binding', async () => {
    const dir = await siteDir();
    await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'H' }]);
    await makeFolder(path.join(dir, 'guides'), [{ file: 'a.md', id: 'a', pagePath: '/guides/a', title: 'A' }]);
    const site = makeSite({ dir, registry, sources: [local('content', ['=/']), local('guides', ['/guides'])] });
    const first = await syncSource(site, 'guides', { registry, publishedPages: NO_PUBLISHED });
    await pin(site, NO_PUBLISHED);
    const before = await bindings(site);
    await mkdir(path.join(dir, 'moved'), { recursive: true });
    await cp(path.join(dir, 'guides'), path.join(dir, 'moved', 'guides'), { recursive: true });
    const moved = makeSite({ dir, registry, sources: [local('content', ['=/']), local('guides', ['/guides'], './moved/guides')] });
    const again = await syncSource(moved, 'guides', { registry, publishedPages: NO_PUBLISHED });
    assert.ok(again.accepted, again.message);
    assert.equal(again.items[0].page_id, first.items[0].page_id);
    await pin(moved, NO_PUBLISHED);
    assert.deepEqual(await bindings(moved), before);
    assert.equal((await readIdentityFile(site.dbPath, site.id)).sourceIds.find((s) => s.source === 'guides').binding, null);
  });
});
