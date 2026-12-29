// Release provenance (foreign database, restored older backup,
// owner mismatch, missing/invalid records after the transition, every
// release path), acceptance by current paths only (scen.mjs §4), --content
// refused for ledger sites, documented plugin exception codes, the address
// filter's always-blocked ranges, select-time verification, the single remote
// source's pin verification and the history limit.
import assert from 'node:assert/strict';
import { cp, rm } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { createPublisher } from '../../dist/publish/index.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { acceptOwnership, readIdentityFile, verifyIdentity } from '../../dist/sources/identity.js';
import { provenanceKey, storePagesReader, transitionKey } from '../../dist/sources/provenance.js';
import { resolveContentRoot, withStateLease } from '../../dist/sources/snapshots.js';
import { digestBytes } from '../../dist/shared/canonical.js';
import { cleanupAll, dbIn, live, setup } from '../publish/helpers.js';
import { NO_PUBLISHED, installPlugins, makeFolder, makeSite, markPublisherHistory, pagesReader, registryOf, removeDir, tempDir, writeFixturePages, writePage } from './helpers.js';

let deployment;
let registry;
const dirs = [];
before(async () => {
  deployment = await tempDir('round3-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(async () => {
  await cleanupAll();
  await Promise.all([deployment, ...dirs].map(removeDir));
});
const local = (id, owns, root = `./${id}`) => ({ id, plugin: 'local-markdown', owns, settings: { root } });

// A store wrapper that hides or rewrites objects (inconsistent state, as after an accidental change).
const tampered = (store, change) => ({ ...store, get: async (key) => change(key, await store.get(key)) });

describe('release provenance with the real publisher (memory store)', () => {
  test('records for every release after the transition; foreign database, older backup, owner mismatch, missing and invalid records are distinct errors', async () => {
    const { ws, store, publisher } = await setup();
    assert.equal((await publisher.publish({ pages: ['help', 'home', 'questions'], requestedBy: 'test' })).state, 'committed');
    publisher.close();
    assert.equal(store.keys().some((k) => k.startsWith('provenance/') || k.startsWith('preview/provenance/')), false, 'a legacy site writes no provenance (byte-identical bucket)');

    await makeFolder(path.join(ws, 'guides'), [{ file: 'g.md', id: 'g', pagePath: '/guides/g', title: 'G' }]);
    const sources = [local('content', ['=/', '/help', '/questions'], './content'), local('guides', ['/guides'])];
    const site = { ...makeSite({ dir: ws, sources, registry, id: 'local' }), dbPath: dbIn(ws) };
    const reader = (s = store) => storePagesReader(s, 'local');
    const publishWith = async (pages) => {
      const root = await resolveContentRoot(site, { registry, persistIdentity: true, publishedPages: reader() });
      const pub = await createPublisher({ store, dbPath: dbIn(ws), cwd: ws, contentRoot: root.root, sourceRoots: root.sourceRoots, settleDelayMs: 20 });
      try {
        return await pub.publish({ pages, requestedBy: 'test' });
      } finally {
        pub.close();
        await root.dispose();
      }
    };
    const gId = async () => (await readIdentityFile(site.dbPath, 'local')).bindings.find((b) => b.source === 'guides').page_id;
    await resolveContentRoot(site, { registry, persistIdentity: true, publishedPages: reader() }).then((r) => r.dispose());
    const published = await publishWith([await gId()]);
    assert.equal(published.state, 'committed', JSON.stringify(published));
    const head = (await live(store)).ref.site_release;
    const record = JSON.parse((await store.get(provenanceKey('live', head))).body.toString('utf8'));
    assert.equal(record.schema, 'release-provenance/1');
    assert.equal(record.site_release_digest, digestBytes((await store.get(`site-releases/${head}.json`)).body));
    assert.equal(record.content_release_digest, digestBytes((await store.get(`content-releases/${record.content_release}.json`)).body));
    assert.deepEqual(record.pages[await gId()], { source: 'guides', native_id: 'g' });
    const transition = JSON.parse((await store.get(transitionKey('live'))).body.toString('utf8'));
    assert.equal(transition.from_generation, (await live(store)).ref.generation);
    // Verifies cleanly.
    await resolveContentRoot(site, { registry, persistIdentity: true, publishedPages: reader() }).then((r) => r.dispose());

    // A rollback and a preview are releases too: both get records.
    const { createPublisher: open } = await import('../../dist/publish/index.js');
    const pub = await open({ store, dbPath: dbIn(ws), cwd: ws, settleDelayMs: 20 });
    const before = (await live(store)).sr.parent;
    assert.equal((await pub.rollback({ to: before, requestedBy: 'test' })).state, 'committed');
    pub.close();
    assert.equal((await store.get(provenanceKey('live', (await live(store)).ref.site_release))).status, 'ok', 'the rollback release has a record');

    const expectCode = async (overrides, code) => {
      const s = { ...site, ...overrides.site };
      await assert.rejects(resolveContentRoot(s, { registry, persistIdentity: true, publishedPages: overrides.reader ?? reader() }), (e) => e.code === code, code);
    };
    // Missing record after the transition.
    await expectCode({ reader: reader(tampered(store, (key, r) => (key.startsWith('provenance/sr_') ? { status: 'missing' } : r))) }, 'SOURCE_PROVENANCE_MISSING');
    // A record that does not match the release's exact bytes.
    await expectCode({ reader: reader(tampered(store, (key, r) => (key.startsWith('provenance/sr_') && r.status === 'ok' ? { ...r, body: Buffer.from(r.body.toString('utf8').replace(/"content_release_digest":"sha256:[0-9a-f]{4}/, '"content_release_digest":"sha256:0000')) } : r))) }, 'SOURCE_PROVENANCE_INVALID');
    // Another state database (it has publisher history, so it is not "missing").
    const otherDb = path.join(ws, '.foliwake', 'other.sqlite');
    await markPublisherHistory(otherDb);
    await expectCode({ site: { dbPath: otherDb } }, 'SOURCE_FOREIGN_STATE');
    // Owner mismatch: the ledger says another owner than the record.
    const backup = path.join(ws, 'backup.sqlite');
    const { DatabaseSync } = await import('node:sqlite');
    const checkpoint = () => {
      const db = new DatabaseSync(dbIn(ws));
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      db.close();
    };
    checkpoint();
    await cp(dbIn(ws), backup);
    {
      const db = new DatabaseSync(dbIn(ws));
      db.prepare("UPDATE page_ledger SET owner = 'guides' WHERE page_id = 'help'").run();
      db.close();
    }
    await expectCode({}, 'SOURCE_IDENTITY_MISMATCH');
    checkpoint();
    await cp(backup, dbIn(ws));
    await rm(`${dbIn(ws)}-wal`, { force: true });
    await rm(`${dbIn(ws)}-shm`, { force: true });
    // A restored older backup: bind and publish more, then restore the copy taken before.
    await writePage(path.join(ws, 'guides'), 'h.md', { id: 'h', pagePath: '/guides/h', title: 'H' });
    await resolveContentRoot(site, { registry, persistIdentity: true, publishedPages: reader() }).then((r) => r.dispose());
    const hId = (await readIdentityFile(site.dbPath, 'local')).bindings.find((b) => b.native_id === 'h').page_id;
    assert.equal((await publishWith([hId])).state, 'committed');
    checkpoint();
    await cp(backup, dbIn(ws));
    await rm(`${dbIn(ws)}-wal`, { force: true });
    await rm(`${dbIn(ws)}-shm`, { force: true });
    await expectCode({}, 'SOURCE_STATE_STALE');
  });
});

describe('acceptance, --content, plugin exceptions, addresses, freshness, limits', () => {
  test('acceptance follows the current path only (scen.mjs §4); live/preview ambiguity assigns nothing', async () => {
    const dir = await tempDir('round3-accept');
    dirs.push(dir);
    await makeFolder(path.join(dir, 'pages'), []);
    await makeFolder(path.join(dir, 'docs'), []);
    const site = makeSite({ dir, registry, sources: [local('pages', ['=/pricing', '=/']), local('docs', ['/docs'])] });
    await markPublisherHistory(site.dbPath);
    // Live head has pricing at /pricing; an older release had it at /docs/pricing.
    const read = async () => ({
      heads: { live: { channel: 'live', site_release: 'sr_2', generation: 2 }, preview: null },
      pages: [{ page_id: 'pricing', path: '/pricing', channel: 'live', generation: 2, current: true }, { page_id: 'pricing', path: '/docs/pricing', channel: 'live', generation: 1, current: false }],
    });
    await resolveContentRoot(site, { registry, persistIdentity: true, publishedPages: read }).then((r) => r.dispose());
    const ledger = (await readIdentityFile(site.dbPath, site.id)).ledger.find((r) => r.page_id === 'pricing');
    assert.equal(ledger.path, '/pricing', 'the current path, not the oldest');
    const accept = (id) => withStateLease(site, 'accept', () => new Date(), async (db) => acceptOwnership(db, site.id, { toSource: id, ownership: site.sources.find((s) => s.id === id).ownership, otherSources: site.sources, acceptedBy: 'test', now: () => new Date() }));
    assert.deepEqual((await accept('docs')).accepted, [], 'an old path never decides the owner');
    assert.deepEqual((await accept('pages')).accepted, ['pricing']);
    await writePage(path.join(dir, 'pages'), 'pricing.md', { id: 'pricing', pagePath: '/pricing', title: 'P' });
    await resolveContentRoot(site, { registry, persistIdentity: true, publishedPages: read }).then((r) => r.dispose());
    assert.equal((await readIdentityFile(site.dbPath, site.id)).bindings.find((b) => b.native_id === 'pricing').page_id, 'pricing');
    // Live and preview disagree (paths of two owners): nothing is assigned.
    const dir2 = await tempDir('round3-ambiguous');
    dirs.push(dir2);
    await makeFolder(path.join(dir2, 'pages'), []);
    await makeFolder(path.join(dir2, 'docs'), []);
    const site2 = makeSite({ dir: dir2, registry, sources: [local('pages', ['=/pricing', '=/']), local('docs', ['/docs'])] });
    await markPublisherHistory(site2.dbPath);
    await resolveContentRoot(site2, { registry, persistIdentity: true, publishedPages: pagesReader([{ page_id: 'pricing', path: '/pricing' }, { page_id: 'pricing', path: '/docs/pricing', channel: 'preview' }]) }).then((r) => r.dispose());
    const outcome = await withStateLease(site2, 'accept', () => new Date(), async (db) => acceptOwnership(db, site2.id, { toSource: 'pages', ownership: site2.sources[0].ownership, otherSources: site2.sources, acceptedBy: 'test', now: () => new Date() }));
    assert.deepEqual(outcome.accepted, []);
    assert.match(outcome.skipped[0].reason, /not all owned by source "pages" alone/);
  });

  test('a documented code thrown by any plugin method is kept (secrets scrubbed); an unknown one is generic', async () => {
    const dir = await tempDir('round3-g2');
    dirs.push(dir);
    const run = async (mode) => syncSource(makeSite({ dir, registry, sources: [{ id: 'f', plugin: 'fixture-failing', owns: ['/f'], settings: { mode, prefix: '/f' } }] }), 'f', { registry, publishedPages: NO_PUBLISHED });
    const coded = await run('throw-coded');
    assert.equal(coded.code, 'SOURCE_UNAUTHORIZED');
    assert.equal(coded.status, 'failed');
    assert.equal((await run('list-coded')).code, 'SOURCE_RATE_LIMITED');
    const odd = await run('throw-odd-code');
    assert.equal(odd.code, 'SOURCE_SYNC_FAILED');
  });

  test('link-local and metadata addresses are refused even for an allowlisted host; RFC 9780 dummy prefix is not public', async () => {
    const { createApprovedFetch, isAlwaysBlocked, isPublicAddress } = await import('../../dist/sources/approved-fetch.js');
    for (const a of ['169.254.169.254', '169.254.1.1', 'fe80::1', 'fd00:ec2::254', '::ffff:169.254.169.254', '64:ff9b::a9fe:a9fe']) assert.equal(isAlwaysBlocked(a), true, a);
    assert.equal(isAlwaysBlocked('10.0.0.1'), false);
    assert.equal(isPublicAddress('100:0:0:1::1'), false);
    const f = createApprovedFetch({ signal: new AbortController().signal, deadline: Date.now() + 5000, limits: { maxItems: 1, maxPageBytes: 1024, maxMediaBytes: 1024, maxRequests: 5 }, budget: { requests: 0 }, policy: { allowHosts: ['cms.internal'], resolve: async () => [{ address: '169.254.169.254', family: 4 }] } });
    await assert.rejects(f('http://cms.internal/'), /link-local or metadata/);
  });

  test('FetchInit.metric: a request kind for the timings; anything but a short lower-case name is refused before sending', async () => {
    const { createApprovedFetch } = await import('../../dist/sources/approved-fetch.js');
    const budget = { requests: 0 };
    const limits = { maxItems: 1, maxPageBytes: 1024, maxMediaBytes: 1024, maxRequests: 5 };
    const f = createApprovedFetch({ signal: new AbortController().signal, deadline: Date.now() + 5000, limits, budget, policy: {} });
    for (const metric of ['Drive-List', 'drive list', '', 'x'.repeat(33), 7]) {
      await assert.rejects(f('https://example.invalid/', { metric }), /metric must match/);
    }
    assert.equal(budget.requests, 0, 'nothing was sent');
  });

  test('sync binds only on a select-time verification', async () => {
    const dir = await tempDir('round3-select');
    dirs.push(dir);
    await writeFixturePages(path.join(dir, 'up'), { revision: 'r1', token: 'tok-value', items: [{ nativeId: 'a', path: '/docs/a', title: 'A', body: 'a' }] });
    const site = makeSite({ dir, registry, sources: [{ id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], settings: { file: './up/pages.json' }, credentials: { token: 'T' } }] });
    let calls = 0;
    const flaky = async (stopAt) => (++calls === 1 ? NO_PUBLISHED(stopAt) : null);
    const result = await syncSource(site, 'docs', { registry, env: { T: 'tok-value' }, publishedPages: flaky });
    assert.equal(result.code, 'SOURCE_IDENTITY_UNVERIFIED');
    assert.equal((await readIdentityFile(site.dbPath, site.id)).bindings.length, 0);
  });

  test('a single remote source’s pin verifies too (lost database refused); a too long history is a clear error', async () => {
    const dir = await tempDir('round3-single');
    dirs.push(dir);
    await writeFixturePages(path.join(dir, 'up'), { revision: 'r1', token: 'tok-value', items: [{ nativeId: 'a', path: '/docs/a', title: 'A', body: 'a' }] });
    const sources = [{ id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], settings: { file: './up/pages.json' }, credentials: { token: 'T' } }];
    const site = makeSite({ dir, registry, sources });
    assert.ok((await syncSource(site, 'docs', { registry, env: { T: 'tok-value' }, publishedPages: NO_PUBLISHED })).accepted);
    // The state database is lost; the snapshot folder survives.
    await rm(site.dbPath, { force: true });
    await assert.rejects(resolveContentRoot(site, { registry, persistIdentity: true, publishedPages: pagesReader([{ page_id: 'x', path: '/x' }]) }), (e) => e.code === 'SOURCE_STATE_MISSING');
    // History limit: an explicit error, never an incomplete history accepted.
    await markPublisherHistory(site.dbPath);
    const { createMemoryStore } = await import('../../dist/store/memory.js');
    const store = createMemoryStore();
    const put = (key, value) => store.putCreateOnly(key, Buffer.from(JSON.stringify(value)));
    await put('content-releases/c.json', { schema: 'content-release/1', html_contract: 1, entries: {} });
    for (let i = 1; i <= 3; i += 1) await put(`site-releases/sr_${i}.json`, { schema: 'site-release/1', site: site.id, content_release: 'c', code_release: 'x', html_contract: 1, parent: i === 1 ? null : `sr_${i - 1}`, operation: { id: 'o', kind: 'publish', pages: [] } });
    await put('refs/live.json', { schema: 'site-ref/1', site: site.id, channel: 'live', generation: 3, site_release: 'sr_3', operation: 'o', committed_at: 't' });
    const limited = storePagesReader(store, site.id, { maxChain: 2 });
    await withStateLease(site, 'test', () => new Date(), async (db) => {
      assert.throws(() => verifyIdentity(db, site.id, { heads: { live: null, preview: null }, pages: [], error: { code: 'SOURCE_HISTORY_LIMIT', message: 'x' } }, () => new Date(), site.sources), (e) => e.code === 'SOURCE_HISTORY_LIMIT');
    });
    const read = await limited({ live: null, preview: null });
    assert.equal(read.error.code, 'SOURCE_HISTORY_LIMIT');
  });
});

describe('--content', () => {
  test('--content is refused for a configuration that needs the page ledger', async () => {
    const { runCommand } = await import('../../dist/cli/commands.js');
    const { writeFile } = await import('node:fs/promises');
    const dir = await tempDir('round3-content');
    dirs.push(dir);
    await makeFolder(path.join(dir, 'content'), [{ file: 'index.md', id: 'home', pagePath: '/', title: 'H' }]);
    await makeFolder(path.join(dir, 'guides'), []);
    for (const sub of ['components', 'scripts', 'styles']) await cp(path.join(process.cwd(), sub), path.join(dir, 'code', sub), { recursive: true });
    const file = path.join(dir, 'foliwake.config.json');
    await writeFile(file, JSON.stringify({ version: 1, sites: [{ id: 'a', code: { root: './code', repository: null }, sources: [local('content', ['=/']), local('guides', ['/guides'])], storage: { endpoint: 'http://127.0.0.1:1', bucket: 'foliwake-test-never' }, stateDir: './state', liveHosts: ['a.localhost'], previewBaseHost: 'preview.a.localhost' }] }));
    await assert.rejects(runCommand({ name: 'preview', args: [], options: { config: file, content: path.join(dir, 'content') } }), /--content cannot be used with site "a"/);
  });
});
