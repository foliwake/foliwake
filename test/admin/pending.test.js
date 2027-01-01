// Pending edits in the admin (design 2026-11-13 §8.1, §8.2): GET /api/sites/:id/pending against a
// REAL `foliwake admin` process (fixture plugins as packages, no network), its per-site coalescing
// and cache (PendingChecks with an injected check and clock), and the structured changes of a
// preview job's syncs (preview-changes.ts).
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { CACHE_MS, FORCE_AFTER_MS, PendingChecks } from '../../dist/admin/pending.js';
import { mergeChanges, syncChanges } from '../../dist/admin/preview-changes.js';
import { loadProjectConfig } from '../../dist/sites/config.js';
import { syncSource } from '../../dist/sources/coordinator.js';
import { NO_PUBLISHED, registryOf, writeFixturePages } from '../sources/helpers.js';
import { installAdminPlugins, request, signIn, sourcesSite, startAdmin, tempProject, writeConfig } from './helpers.js';

const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});

const SECRET = 'SENTINEL-TOKEN-pending';

describe('GET /api/sites/:id/pending (real admin process)', () => {
  test('per source: ok with changed/new/removed against the selected snapshot, a working folder unsupported; signed-in only; nothing stored', async () => {
    const p = await tempProject(['alpha']);
    cleanup.push(() => rm(p.dir, { recursive: true, force: true }));
    const registry = await installAdminPlugins(p.dir);
    const upstream = path.join(p.dir, 'upstream');
    await writeFixturePages(upstream, { revision: 'r1', token: SECRET, items: [{ nativeId: 'doc:intro', path: '/guides/intro', title: 'Intro', body: 'Hello.' }, { nativeId: 'doc:old', path: '/guides/old', title: 'Old', body: 'Old.' }] });
    await writeConfig(p.file, {
      version: 1,
      sites: [
        sourcesSite('alpha', [
          { id: 'content', plugin: 'local-markdown', owns: ['=/', '/lessons'], settings: { root: './content-alpha' } },
          { id: 'guides', plugin: 'fixture-pages', displayName: 'Guides', owns: ['/guides'], settings: { file: './upstream/pages.json' }, credentials: { token: 'FIX_TOKEN' } },
        ]),
      ],
    });
    const env = { FOLIWAKE_PLUGINS: registry, FIX_TOKEN: SECRET };
    const project = await loadProjectConfig({ file: p.file, env });
    const site = project.sites.get('alpha');
    const synced = await syncSource(site, 'guides', { registry: await registryOf(registry), env, publishedPages: NO_PUBLISHED });
    assert.equal(synced.accepted, true, synced.message);
    // Upstream after the sync: intro edited (new revision), old gone, a new page.
    await writeFixturePages(upstream, { revision: 'r2', token: SECRET, items: [{ nativeId: 'doc:intro', path: '/guides/intro', title: 'Intro', body: 'Hello again.' }, { nativeId: 'doc:new', path: '/guides/new', title: 'New', body: 'New.' }] });

    const admin = await startAdmin(p.file, { env });
    cleanup.push(() => admin.stop());
    const anonymous = await request(admin, { path: '/api/sites/alpha/pending' });
    assert.equal(anonymous.status, 401);
    const client = await signIn(admin);
    const res = await client.get('/api/sites/alpha/pending');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const answer = res.json;
    const guides = answer.sources.find((s) => s.source === 'guides');
    assert.equal(guides.status, 'ok', `${guides.code}: ${guides.reason}`);
    assert.equal(guides.counts.new, 1);
    assert.equal(guides.counts.removed, 1);
    assert.equal(guides.counts.changed + guides.counts.unknown, 1, 'the edited page is changed (or unknown when the fixture lists no revision)');
    const content = answer.sources.find((s) => s.source === 'content');
    assert.deepEqual([content.status, content.code], ['unsupported', 'WORKING_FOLDER']);
    assert.deepEqual(Object.keys(answer.refs).sort(), ['live', 'preview', 'selected']);
    assert.equal(answer.refs.selected.guides, synced.snapshot);
    assert.ok(!JSON.stringify(answer).includes(SECRET), 'no credential value in the answer');
    // Read-only: the selection did not move; a second call within the cache window is the same answer.
    const again = (await client.get('/api/sites/alpha/pending')).json;
    assert.equal(again.checkedAt, answer.checkedAt, 'served from the cache');
    assert.equal((await client.get('/api/sites/nope/pending')).status, 404);
    // Asked apart and more often (src/admin/site-refs.ts): the storage of this site does not answer, which is no error.
    const refs = await client.get('/api/sites/alpha/refs');
    assert.deepEqual([refs.status, refs.json], [200, { refs: null }]);
    assert.equal((await client.get('/api/sites/nope/refs')).status, 404);
    assert.equal((await request(admin, { path: '/api/sites/alpha/refs' })).status, 401);
  });
});

describe('PendingChecks: coalescing and cache', () => {
  const site = { id: 's', sources: [{ id: 'a', configDigest: 'd1', enabled: true }], missingCredentials: ['X'], stateDir: '/nonexistent', dbPath: '/nonexistent/db' };
  const answer = (source, extra = {}) => ({ source, status: 'ok', code: null, reason: null, checkedAt: 'now', retryAfterMs: null, counts: { changed: 1, new: 0, removed: 0, unknown: 0 }, changes: [], ...extra });

  test('one check in flight per site; answers cached for CACHE_MS; force only after FORCE_AFTER_MS', async () => {
    let now = 1_000_000;
    let calls = 0;
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const checks = new PendingChecks({ now: () => now, check: async (_site, id) => (calls += 1, await gate, answer(id)) });
    const opts = { registry: null, env: {}, timeoutMs: 1000 };
    const both = Promise.all([checks.run(site, opts), checks.run(site, opts)]);
    release();
    const [one, two] = await both;
    assert.equal(calls, 1, 'coalesced');
    assert.equal(one, two);
    assert.equal(one.refsError, 'storage credentials are not set on the server');
    now += CACHE_MS - 1;
    await checks.run(site, opts);
    assert.equal(calls, 1, 'cached');
    await checks.run(site, { ...opts, force: true });
    assert.equal(calls, 2, 'forced after FORCE_AFTER_MS');
    now += FORCE_AFTER_MS - 1;
    await checks.run(site, { ...opts, force: true });
    assert.equal(calls, 2, 'a force within FORCE_AFTER_MS is served from the cache');
    now += CACHE_MS;
    await checks.run(site, opts);
    assert.equal(calls, 3, 'expired');
    await checks.run({ ...site, sources: [{ id: 'a', configDigest: 'd2', enabled: true }] }, opts);
    assert.equal(calls, 4, 'a changed configuration is checked again');
  });

  test('a rate-limited source keeps the answer until its retryAfter, also against force; a throw becomes unavailable', async () => {
    let now = 0;
    let calls = 0;
    const checks = new PendingChecks({ now: () => now, check: async (_site, id) => (calls += 1, answer(id, { status: 'unavailable', code: 'SOURCE_RATE_LIMITED', retryAfterMs: 120_000 })) });
    const opts = { registry: null, env: {}, timeoutMs: 1000 };
    await checks.run(site, opts);
    now += 60_000;
    await checks.run(site, { ...opts, force: true });
    assert.equal(calls, 1);
    now += 61_000;
    await checks.run(site, opts);
    assert.equal(calls, 2);
    const failing = new PendingChecks({ check: async () => { throw new Error('boom'); } });
    const out = await failing.run(site, opts);
    assert.deepEqual([out.sources[0].status, out.sources[0].code], ['unavailable', 'PENDING_CHECK_FAILED']);
  });
});

describe('preview job result.changes (syncChanges)', () => {
  const it = (native_id, digest, extra = {}) => ({ native_id, page_id: `p-${native_id}`, path: `/x/${native_id}`, document: `${native_id}.md`, digest, ...extra });
  test('changed by digest or path, added, removed, deferred with file, affected', () => {
    const before = [it('a', 'd1'), it('b', 'd1'), it('c', 'd1'), it('m', 'd1')];
    const after = [it('a', 'd1'), it('b', 'd2'), it('m', 'd1', { path: '/x/moved' }), it('n', 'd1'), it('k', 'd1')];
    const diagnostics = [{ code: 'SOURCE_ITEM_DEFERRED', severity: 'warning', operation: 'readPage', source: 's', nativeId: 'a', origin: { kind: 'file', file: 'a.md', line: 1, column: 1 }, message: 'still being saved', fix: null, retryable: true }];
    const changes = syncChanges(before, after, diagnostics, { affected: [{ nativeId: 'k', pageId: 'p-k', path: '/x/k', reasons: ['links-to-updated-page'] }] });
    assert.deepEqual(changes, { changed: ['p-b', 'p-m'], added: ['p-k', 'p-n'], removed: ['p-c'], deferred: [{ pageId: 'p-a', file: 'a.md', message: 'still being saved' }], affected: ['p-k'] });
    assert.deepEqual(syncChanges(null, [it('a', 'd')], [], undefined).added, ['p-a'], 'nothing selected before: every page is added');
    assert.deepEqual(mergeChanges([changes, { changed: ['p-z'], added: [], removed: ['p-c'], deferred: [], affected: [] }]).removed, ['p-c']);
  });
});
