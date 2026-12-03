// Design B: only complete valid snapshots are selected; every attempt is
// recorded; a stale source's pages are never silently published from an
// older snapshot. Plus the owner items: no `unchanged` page
// result in v1, sync of a disabled/uninstalled source explains itself.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { syncSource } from '../../dist/sources/coordinator.js';
import { readIdentityFile } from '../../dist/sources/identity.js';
import { readLatestAttempts } from '../../dist/sources/attempts.js';
import { readSelection, refuseStalePages, staleSources, summarizeSources } from '../../dist/sources/snapshots.js';
import { validatePageResult } from '../../dist/sources/validate.js';
import { installPlugins, makeSite, registryOf, removeDir, tempDir, writeFixturePages, treeBytes, NO_PUBLISHED, pagesReader, markPublisherHistory } from './helpers.js';

const NO_PAGES = NO_PUBLISHED;
const TOKEN = 'selection-token';
let deployment;
let registry;
const dirs = [];
before(async () => {
  deployment = await tempDir('selection-plugins');
  registry = await registryOf(await installPlugins(deployment));
});
after(() => Promise.all([deployment, ...dirs].map(removeDir)));
async function prepare(items) {
  const dir = await tempDir('selection');
  dirs.push(dir);
  const file = await writeFixturePages(path.join(dir, 'up'), { revision: 'r1', token: TOKEN, items });
  const site = makeSite({ dir, sources: [{ id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], settings: { file: './up/pages.json' }, credentials: { token: 'DOCS_TOKEN' } }], registry });
  const sync = (options = {}) => syncSource(site, 'docs', { registry, env: { DOCS_TOKEN: TOKEN }, publishedPages: NO_PAGES, ...options });
  const rewrite = (revision, list) => writeFile(file, JSON.stringify({ revision, token: TOKEN, items: list }));
  return { dir, site, sync, rewrite };
}
const A = { nativeId: 'a', path: '/docs/a', title: 'A', body: 'A.' };
const B = { nativeId: 'b', path: '/docs/b', title: 'B', body: 'B.' };

describe('only complete valid snapshots are selected', () => {
  test('an item failure is a rejected attempt; the previous snapshot stays and the source is stale for that item', async () => {
    const { site, sync, rewrite } = await prepare([A, B]);
    const good = await sync();
    assert.equal(good.status, 'selected');
    await rewrite('r2', [{ ...A, body: 'A2.' }, { ...B, fail: true }]);
    const bad = await sync();
    assert.equal(bad.status, 'rejected');
    assert.equal(bad.accepted, false);
    assert.equal(bad.selected.snapshot, good.snapshot);
    assert.equal(bad.snapshot, null);
    const attempts = await readLatestAttempts(site.dbPath, site.id);
    assert.equal(attempts.get('docs').latest.status, 'rejected');
    assert.deepEqual(attempts.get('docs').latest.failed_items.map((f) => [f.native_id, f.code]), [['b', 'SOURCE_UNAVAILABLE']]);
    const bId = attempts.get('docs').latest.failed_items[0].page_id;
    const aId = good.items.find((i) => i.native_id === 'a').page_id;
    const stale = await staleSources(site);
    assert.equal(stale.length, 1);
    assert.equal(stale[0].whole, false);
    assert.equal(stale[0].selected.snapshot, good.snapshot);
    const summary = (await summarizeSources(site, registry)).sources[0];
    assert.equal(summary.stale, true);
    assert.equal(summary.latestAttempt.status, 'rejected');
    // No silent substitution: the failed page is refused, an unaffected one may proceed, --use-selected is explicit.
    const state = await readIdentityFile(site.dbPath, site.id);
    assert.throws(() => refuseStalePages({ stale, requested: [bId], state, useSelected: [] }), (e) => e.code === 'SOURCE_SYNC_REJECTED' && /--use-selected docs/.test(e.message) && e.message.includes(bId));
    refuseStalePages({ stale, requested: [aId], state, useSelected: [] });
    refuseStalePages({ stale, requested: [bId], state, useSelected: ['docs'] });
    // Preview of every page (no list) refuses while any source is stale.
    assert.throws(() => refuseStalePages({ stale, requested: null, state, useSelected: [] }), (e) => e.code === 'SOURCE_SYNC_REJECTED');
    // A successful sync clears it.
    await rewrite('r3', [A, B]);
    assert.ok((await sync()).accepted);
    assert.deepEqual(await staleSources(site), []);
  });

  test('a whole-source failure (discovery) refuses every page of the source', async () => {
    const { site, sync, rewrite } = await prepare([A, B]);
    const first = await sync();
    assert.equal(first.status, 'selected');
    const aId = first.items.find((i) => i.native_id === 'a').page_id;
    await writeFile(path.join(site.stateDir, '..', 'up', 'pages.json'), JSON.stringify({ revision: 'r2', token: 'rotated', items: [A, B] }));
    const down = await sync();
    assert.equal(down.status, 'failed');
    const stale = await staleSources(site);
    assert.equal(stale[0].whole, true);
    const state = await readIdentityFile(site.dbPath, site.id);
    assert.throws(() => refuseStalePages({ stale, requested: [aId], state, useSelected: [] }), (e) => e.code === 'SOURCE_SYNC_REJECTED');
    void rewrite;
  });

  test('an interrupted attempt (process gone) is recorded as failed by the next job', async () => {
    const { site, sync } = await prepare([A, B]);
    assert.equal((await sync()).status, 'selected');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(site.dbPath);
    db.prepare("INSERT INTO source_attempts (site, source, sequence, started_at, status, config_digest, pid, host, proc_start) VALUES ('test', 'docs', 50, 't', 'running', 'x', 999999, ?, NULL)").run((await import('node:os')).hostname());
    db.close();
    const next = await sync();
    assert.equal(next.attempt, 51);
    const check = new DatabaseSync(site.dbPath);
    const row = check.prepare("SELECT status, code FROM source_attempts WHERE sequence = 50").get();
    check.close();
    assert.deepEqual({ ...row }, { status: 'failed', code: 'SOURCE_SYNC_INTERRUPTED' });
  });

  test('budget exhaustion and cancellation are recorded; the selection is kept', async () => {
    const { site, sync } = await prepare([A, B]);
    const good = await sync();
    const small = await sync({ limits: { maxItems: 1 } });
    assert.equal(small.code, 'SOURCE_LIMIT_EXCEEDED');
    assert.equal(small.selected.snapshot, good.snapshot);
    const controller = new AbortController();
    controller.abort();
    assert.equal((await sync({ signal: controller.signal })).status, 'cancelled');
    assert.equal((await readLatestAttempts(site.dbPath, site.id)).get('docs').latest.status, 'cancelled');
    assert.equal((await readSelection(site, 'docs')).snapshot, good.snapshot);
  });

  test('a credential value in a stored field never persists: the item is invalid output', async () => {
    const { sync } = await prepare([A, { ...B, leakToken: true }]);
    const result = await sync();
    assert.equal(result.status, 'rejected');
    assert.equal(result.code, 'SOURCE_INVALID_OUTPUT');
    assert.ok(!JSON.stringify(result).includes(TOKEN));
  });

  test('a credential value in a media fingerprint never persists (acquisition.json): the item is invalid output', async () => {
    const { site, sync } = await prepare([A, { ...B, image: { name: 'road.jpg', file: 'road.jpg', alt: 'Road', fingerprintLeaksToken: true } }]);
    const result = await sync();
    assert.equal(result.status, 'rejected');
    assert.equal(result.code, 'SOURCE_INVALID_OUTPUT');
    assert.ok(!JSON.stringify(result).includes(TOKEN));
    assert.ok(!Object.values(await treeBytes(site.stateDir)).some((b) => Buffer.from(b, 'base64').includes(TOKEN)), 'no state file holds the credential');
  });
});

describe('owner decisions', () => {
  test('v1 has no `unchanged` page result', () => {
    const answer = validatePageResult({ kind: 'unchanged', nativeId: 'a', pageId: 'a', fingerprint: 'f' }, { nativeId: 'a', pageId: 'a' });
    assert.equal(answer.ok, false);
    assert.match(answer.problem, /no `unchanged`/);
  });

  test('sync of a disabled or uninstalled source is unavailable and says what is kept', async () => {
    const dir = await tempDir('selection-disabled');
    dirs.push(dir);
    const site = makeSite({ dir, sources: [{ id: 'docs', plugin: 'google-docs', owns: ['/docs'], settings: {}, enabled: false }], registry });
    const disabled = await syncSource(site, 'docs', { registry, publishedPages: NO_PAGES });
    assert.equal(disabled.status, 'failed');
    assert.match(disabled.message, /sync is unavailable: source "docs" is disabled \(enabled: false\)\. nothing is selected yet; published pages are kept and its ownership stays reserved/);
    const enabled = makeSite({ dir, sources: [{ id: 'docs', plugin: 'google-docs', owns: ['/docs'], settings: {} }], registry });
    const uninstalled = await syncSource(enabled, 'docs', { registry, publishedPages: NO_PAGES });
    assert.equal(uninstalled.code, 'SOURCE_PLUGIN_UNAVAILABLE');
    // google-docs is shipped but not selected by this registry: disabled by configuration.
    assert.match(uninstalled.message, /disabled by configuration\. Shipped with this engine but not selected .*restart Foliwake\. nothing is selected yet.*ownership stays reserved/);
    const planned = makeSite({ dir, sources: [{ id: 'docs', plugin: 'notion', owns: ['/docs'], settings: {} }], registry });
    assert.match((await syncSource(planned, 'docs', { registry, publishedPages: NO_PAGES })).message, /planned, not installed.*ownership stays reserved/);
  });
});

describe('details', () => {
  test('more than 1000 failed items: the attempt is truncated and counts as a whole-source failure', async () => {
    const many = Array.from({ length: 1003 }, (_, i) => ({ nativeId: `n${i}`, path: `/docs/n${i}`, title: `N${i}`, body: 'x', fail: true }));
    const { site, sync } = await prepare([A]);
    const good = await sync();
    assert.equal(good.status, 'selected');
    await writeFile(path.join(site.stateDir, '..', 'up', 'pages.json'), JSON.stringify({ revision: 'r2', token: TOKEN, items: [A, ...many] }));
    const bad = await sync({ limits: { maxRequests: 100_000 } });
    assert.equal(bad.status, 'rejected');
    const latest = (await readLatestAttempts(site.dbPath, site.id)).get('docs').latest;
    assert.equal(latest.truncated, true);
    assert.equal(latest.failed_items.length, 1000);
    const stale = await staleSources(site);
    assert.equal(stale[0].whole, true, 'unlisted failed pages can never publish silently');
    const state = await readIdentityFile(site.dbPath, site.id);
    assert.throws(() => refuseStalePages({ stale, requested: [good.items[0].page_id], state, useSelected: [] }), (e) => e.code === 'SOURCE_SYNC_REJECTED' && /for the whole source/.test(e.message));
  });

  test('the refusal offers all three ways out; named healthy pages pass with a warning for non-failed pages of a stale source', async () => {
    const { site, sync, rewrite } = await prepare([A, B]);
    const good = await sync();
    await rewrite('r2', [A, { ...B, fail: true }]);
    await sync();
    const stale = await staleSources(site);
    const state = await readIdentityFile(site.dbPath, site.id);
    const bId = good.items.find((i) => i.native_id === 'b').page_id;
    const aId = good.items.find((i) => i.native_id === 'a').page_id;
    assert.throws(() => refuseStalePages({ stale, requested: [bId], state, useSelected: [] }), (e) => /\(1\) sync "docs" again/.test(e.message) && /\(2\) name only pages of healthy sources explicitly/.test(e.message) && /\(3\) pass --use-selected docs/.test(e.message));
    const { warnings } = refuseStalePages({ stale, requested: [aId, 'some-other-page'], state, useSelected: [] });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /did not fail but come from its older snapshot/);
  });

  test('a running attempt of another host is shown as foreign (it cannot be checked)', async () => {
    const { site, sync } = await prepare([A]);
    await sync();
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(site.dbPath);
    db.prepare("INSERT INTO source_attempts (site, source, sequence, started_at, status, config_digest, pid, host, proc_start) VALUES ('test', 'docs', 77, 't', 'running', 'x', 1, 'some-other-host', NULL)").run();
    db.close();
    const summary = (await summarizeSources(site, registry)).sources[0];
    assert.equal(summary.latestAttempt.status, 'running');
    assert.equal(summary.latestAttempt.runner, 'foreign-host');
  });

  test('private-network access is a per-source operator setting; another source never inherits it', async () => {
    const http = await import('node:http');
    const server = http.createServer((req, res) => res.end('ok'));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/`;
    try {
      const dir = await tempDir('selection-network');
      dirs.push(dir);
      const site = makeSite({
        dir,
        registry,
        sources: [
          { id: 'cms', plugin: 'fixture-failing', owns: ['/cms'], settings: { mode: 'fetch', url, prefix: '/cms' }, operator: { allowPrivateHosts: ['127.0.0.1'] } },
          { id: 'other', plugin: 'fixture-failing', owns: ['/other'], settings: { mode: 'fetch', url, prefix: '/other' } },
        ],
      });
      assert.deepEqual(site.sources[0].allowPrivateHosts, ['127.0.0.1']);
      assert.deepEqual(site.sources[1].allowPrivateHosts, []);
      const allowed = await syncSource(site, 'cms', { registry, publishedPages: NO_PAGES });
      assert.equal(allowed.status, 'selected', allowed.message);
      const refused = await syncSource(site, 'other', { registry, publishedPages: NO_PAGES });
      assert.equal(refused.status, 'failed');
      assert.match(refused.message, /non-public address .*operator\.allowPrivateHosts/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
