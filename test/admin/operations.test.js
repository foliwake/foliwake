// Explicit Sync / Preview / Publish
// from the dashboard API, against REAL `foliwake admin` processes, the real
// engine and the local SeaweedFS store. Covered:
// - a sync job never changes refs; its pinned revision is shown;
// - preview may sync first, as a separate operation; a failed sync keeps the
//   previously selected snapshot AND refs/preview.json byte-identical;
// - publish needs the reviewed version, publishes only the selected pages,
//   and is refused (live unchanged) when the preview or a snapshot changed;
// - syncs are coalesced per source (two tabs), cancellable, bounded and do
//   not block the HTTP server; auth/CSRF/Host rules apply to every new route;
// - two admin processes on one configuration.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { runCommand } from '../../dist/cli/commands.js';
import { codePrepareThroughCore } from '../helpers/core-sync.js';
import { createS3Store } from '../../dist/store/index.js';
import { makeProject } from '../publish/sites-helpers.js';
import { writeFixturePages } from '../sources/helpers.js';
import { deleteTestBucket } from '../store/helpers.js';
import { installAdminPlugins, request, signIn, startAdmin } from './helpers.js';

const reachable = await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
const skip = process.env.FOLIWAKE_SKIP_STORE === '1' || !reachable ? 'local SeaweedFS not reachable or FOLIWAKE_SKIP_STORE=1' : false;
const SECRET = 'ops-test-token-5e1f';

describe('admin sync, preview and publish jobs (SeaweedFS)', { skip }, () => {
  let project;
  let env;
  let admin;
  let client;
  const stops = [];

  const storeOf = (id) => createS3Store(project.site(id).store);
  async function getBytes(id, key) {
    const got = await storeOf(id).get(key);
    return got.status === 'ok' ? got.body : null;
  }
  const refs = async (id) => ({ live: await getBytes(id, 'refs/live.json'), preview: await getBytes(id, 'refs/preview.json') });
  async function liveEntries(id) {
    const ref = JSON.parse(await getBytes(id, 'refs/live.json'));
    const sr = JSON.parse(await getBytes(id, `site-releases/${ref.site_release}.json`));
    return JSON.parse(await getBytes(id, `content-releases/${sr.content_release}.json`)).entries;
  }
  const selectionFile = (id, source) => path.join(project.site(id).stateDir, 'sources', source, 'selected.json');
  const docs = (revision, body, extra = {}) => writeFixturePages(path.join(project.root, 'a-docs'), { revision, token: SECRET, items: [{ nativeId: 'doc:a', path: '/docs/a', title: 'Doc A', body, ...extra }] });

  async function cli(name, args, site, extra = {}) {
    const lines = [];
    const errors = [];
    const log = console.log;
    const error = console.error;
    console.log = (...v) => lines.push(v.join(' '));
    console.error = (...v) => errors.push(v.join(' '));
    try {
      const code = await runCommand({ name, args, options: { config: project.file, site, ...extra } });
      return { code, out: lines.join('\n'), err: errors.join('\n') };
    } finally {
      console.log = log;
      console.error = error;
    }
  }

  async function waitJob(c, site, id, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const got = await c.get(`/api/sites/${site}/operations/${id}`);
      assert.equal(got.status, 200, got.text);
      if (got.json.state !== 'running') return got.json;
      if (Date.now() > deadline) throw new Error(`job ${id} still running: ${got.text}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  async function run(c, site, route, body) {
    const started = await c.post(`/api/sites/${site}${route}`, body);
    assert.equal(started.status, 202, started.text);
    return waitJob(c, site, started.json.job.id);
  }

  before(async () => {
    project = await makeProject({ ids: ['a', 'b'] });
    const registry = await installAdminPlugins(project.root);
    process.env.FOLIWAKE_PLUGINS = registry;
    process.env.DOCS_TOKEN = SECRET;
    await docs('r1', 'Docs v1.');
    const config = JSON.parse(await readFile(project.file, 'utf8'));
    config.sites = config.sites.map((site) =>
      site.id === 'a'
        ? { ...site, sources: [
            { id: 'content', plugin: 'local-markdown', owns: ['=/', '/help', '/questions'], settings: { root: site.sources[0].settings.root } },
            { id: 'docs', plugin: 'fixture-pages', owns: ['/docs'], settings: { file: './a-docs/pages.json' }, credentials: { token: 'DOCS_TOKEN' } },
          ] }
        : { ...site, sources: [
            { id: 'content', plugin: 'local-markdown', owns: ['=/', '/help', '/questions'], settings: { root: site.sources[0].settings.root } },
            { id: 'slow', plugin: 'fixture-hang', owns: ['/slow'], settings: { marker: './b-marker.txt' } },
          ] });
    await writeFile(project.file, JSON.stringify(config, null, 2));
    for (const id of ['a', 'b']) assert.ok(project.site(id).store.bucket.startsWith('foliwake-test-'));
    env = { FOLIWAKE_PLUGINS: registry, DOCS_TOKEN: SECRET, FOLIWAKE_SETTLE_DELAY_MS: '20', FOLIWAKE_ADMIN_SYNC_TIMEOUT_MS: '4000' };
    assert.equal((await codePrepareThroughCore({ configFile: project.file, site: 'a' })).code, 0);
    admin = await startAdmin(project.file, { env });
    stops.push(() => admin.stop());
    client = await signIn(admin);
  });

  after(async () => {
    for (const stop of stops.reverse()) await stop();
    delete process.env.FOLIWAKE_PLUGINS;
    delete process.env.DOCS_TOKEN;
    if (!project) return;
    for (const id of ['a', 'b']) await deleteTestBucket(project.site(id).store).catch(() => {});
    await project.cleanup();
  });

  test('every new route keeps the admin rules: Host 421, no session 401, missing CSRF / foreign Origin 403; nothing starts', async () => {
    const routes = ['/api/sites/a/sources/docs/sync', '/api/sites/a/preview', '/api/sites/a/publish', '/api/sites/a/operations/job_0/cancel'];
    for (const p of routes) {
      assert.equal((await request(admin, { method: 'POST', path: p, headers: { Origin: admin.origin }, body: {} })).status, 401, p);
      assert.equal((await request(admin, { method: 'POST', path: p, headers: { Cookie: client.cookie, Origin: admin.origin }, body: {} })).status, 403, `${p} without CSRF`);
      assert.equal((await client.post(p, {}, { Origin: 'http://evil.example' })).status, 403, `${p} foreign origin`);
      assert.equal((await request(admin, { method: 'POST', path: p, host: 'evil.example', headers: { Cookie: client.cookie, Origin: admin.origin, 'X-Foliwake-CSRF': client.csrf }, body: {} })).status, 421, `${p} forged host`);
    }
    for (const p of ['/api/sites/a/operations', '/api/sites/a/release']) assert.equal((await request(admin, { path: p })).status, 401, p);
    assert.deepEqual((await client.get('/api/sites/a/operations')).json.operations, [], 'nothing was started');
    assert.equal(await getBytes('a', 'refs/preview.json'), null);
  });

  test('a sync job selects a snapshot and shows its pinned revision; refs are never touched', async () => {
    const before = await refs('a');
    const job = await run(client, 'a', '/sources/docs/sync');
    assert.equal(job.state, 'succeeded', JSON.stringify(job));
    assert.equal(job.kind, 'sync');
    assert.match(job.steps[0].snapshot, /^ss_/);
    assert.equal(job.steps[0].revision, 'r1');
    assert.deepEqual(await refs('a'), before, 'sync never changes refs/live.json or refs/preview.json');
    const view = (await client.get('/api/sites/a')).json;
    const sync = view.sources.find((s) => s.id === 'docs').states.sync;
    assert.equal(sync.snapshot, job.steps[0].snapshot);
    assert.equal(sync.revision, 'r1');
    assert.equal(typeof sync.sequence, 'number');
    assert.equal(view.sources.find((s) => s.id === 'docs').latestAttempt.status, 'selected');
    assert.ok(!JSON.stringify(job).includes(SECRET));
    // A Markdown folder has no snapshot to sync; an unknown source is 404.
    assert.equal((await client.post('/api/sites/a/sources/content/sync')).json.error.code, 'SOURCE_WORKING_FOLDER');
    assert.equal((await client.post('/api/sites/a/sources/nope/sync')).status, 404);
  });

  test('preview records its snapshots; publish needs the reviewed version and publishes only the selected pages', async () => {
    const preview = await run(client, 'a', '/preview', { pages: null });
    assert.equal(preview.state, 'succeeded', JSON.stringify(preview));
    const release = (await client.get('/api/sites/a/release')).json;
    assert.equal(release.preview.release, preview.result.siteRelease);
    assert.equal(release.preview.current, true);
    assert.deepEqual(Object.keys(release.preview.inputs), ['docs']);
    assert.equal(release.preview.inputs.docs.revision, 'r1');
    const sources = { docs: release.preview.inputs.docs.snapshot };
    const expected = { preview: preview.result.siteRelease, live: release.live.release, sources };
    assert.deepEqual(release.expect, expected);
    const docsPage = release.pages.find((p) => p.source === 'docs');
    assert.equal(docsPage.state, 'new');
    const liveBefore = await getBytes('a', 'refs/live.json');

    // No reviewed version → refused before any job starts.
    const missing = await client.post('/api/sites/a/publish', { pages: [docsPage.pageId] });
    assert.equal(missing.status, 400);
    assert.equal(missing.json.error.code, 'EXPECT_REQUIRED');
    assert.deepEqual(await getBytes('a', 'refs/live.json'), liveBefore);

    // Only the selected page goes live.
    const published = await run(client, 'a', '/publish', { pages: [docsPage.pageId], expect: release.expect });
    assert.equal(published.state, 'succeeded', JSON.stringify(published));
    const live = await liveEntries('a');
    assert.deepEqual(Object.keys(live), ['/docs/a']);
    assert.equal(live['/docs/a'].page_id, docsPage.pageId);
    const after = (await client.get('/api/sites/a/release')).json;
    assert.equal(after.pages.find((p) => p.pageId === docsPage.pageId).state, 'same');
    assert.equal(after.pages.find((p) => p.path === '/help').state, 'new', 'an unselected previewed page is not published');
  });

  test('a stale expected version is refused with "review the preview again"; a fresh snapshot is never substituted; live unchanged', async () => {
    const reviewed = (await client.get('/api/sites/a/release')).json;
    const help = reviewed.pages.find((p) => p.path === '/help');
    // Upstream moves on and is synced: the preview is no longer what the selections say.
    await docs('r2', 'Docs v2.');
    assert.equal((await run(client, 'a', '/sources/docs/sync')).state, 'succeeded');
    const now = (await client.get('/api/sites/a/release')).json;
    assert.equal(now.preview.current, false);
    assert.notEqual(now.selections.docs.snapshot, reviewed.preview.inputs.docs.snapshot);
    const liveBefore = await getBytes('a', 'refs/live.json');
    const refused = await run(client, 'a', '/publish', { pages: [help.pageId], expect: reviewed.expect });
    assert.equal(refused.state, 'failed');
    assert.equal(refused.code, 'PUBLISH_PREVIEW_CHANGED');
    assert.match(refused.message, /Source "docs" changed since the preview[\s\S]*Review the preview again/);
    // What the reviewer saw must also match: a forged snapshot list is refused.
    const forged = await run(client, 'a', '/publish', { pages: [help.pageId], expect: { preview: reviewed.expect.preview, sources: { docs: now.selections.docs.snapshot } } });
    assert.equal(forged.code, 'PUBLISH_PREVIEW_CHANGED');
    assert.deepEqual(await getBytes('a', 'refs/live.json'), liveBefore, 'refs/live.json unchanged');

    // Another preview (here from the CLI) replaces the reviewed one.
    assert.equal((await cli('preview', [], 'a', { json: true })).code, 0);
    const replaced = await run(client, 'a', '/publish', { pages: [help.pageId], expect: now.expect });
    assert.equal(replaced.code, 'PUBLISH_PREVIEW_CHANGED');
    assert.match(replaced.message, /you reviewed sr_[0-9a-f]{32}, the current preview is sr_[0-9a-f]{32}/);
    assert.deepEqual(await getBytes('a', 'refs/live.json'), liveBefore);

    // Review again → publish works; the docs page is v2 (the reviewed one), never something newer.
    await docs('r3', 'Docs v3, synced after the review.');
    const fresh = (await client.get('/api/sites/a/release')).json;
    const ok = await run(client, 'a', '/publish', { pages: [help.pageId, fresh.pages.find((p) => p.source === 'docs').pageId], expect: fresh.expect });
    assert.equal(ok.state, 'succeeded', JSON.stringify(ok));
    const live = await liveEntries('a');
    const body = (await getBytes('a', `blobs/sha256/${live['/docs/a'].body.replace('sha256:', '')}`)).toString('utf8');
    assert.match(body, /Docs v2\./);
  });

  test('a failed sync — alone or before a preview — keeps the selected snapshot and refs/preview.json byte-identical', async () => {
    const selection = await readFile(selectionFile('a', 'docs'));
    const before = await refs('a');
    const releaseBefore = (await client.get('/api/sites/a/release')).json;
    await docs('r4', 'Docs v4.', { fail: true });

    const sync = await run(client, 'a', '/sources/docs/sync');
    assert.equal(sync.state, 'failed');
    assert.match(sync.message, /Not accepted[\s\S]*previous selection is kept/);
    // Problems for authors: every diagnostic as fields (file, plain message, hint, code), on the job and its step.
    assert.ok(sync.problems.length > 0, JSON.stringify(sync));
    assert.deepEqual(sync.steps[0].problems, sync.problems);
    for (const problem of sync.problems) {
      assert.equal(typeof problem.code, 'string');
      assert.equal(problem.source, 'docs');
      assert.ok(problem.message && !problem.message.includes('<path>'), JSON.stringify(problem));
    }
    assert.deepEqual(await readFile(selectionFile('a', 'docs')), selection, 'selection unchanged');
    assert.deepEqual(await refs('a'), before, 'preview and live byte-identical');
    const view = (await client.get('/api/sites/a')).json;
    const state = view.sources.find((s) => s.id === 'docs').states.sync;
    assert.equal(state.failed, true);
    assert.equal(state.selected.snapshot, releaseBefore.selections.docs.snapshot, 'the kept snapshot is shown');

    const preview = await run(client, 'a', '/preview', { pages: null, syncFirst: ['docs'] });
    assert.equal(preview.state, 'failed');
    assert.deepEqual(preview.steps.map((s) => [s.kind, s.state]), [['sync', 'failed'], ['preview', 'skipped']], 'sync and preview are separate steps');
    assert.match(preview.message, /The preview was not updated/);
    assert.deepEqual(preview.problems.map((p) => p.code), sync.problems.map((p) => p.code), 'the preview job carries the sync step\'s problems');
    const attempt = (await client.get('/api/sites/a/release')).json.lastAttempt;
    assert.deepEqual(attempt.problems.map((p) => p.code), sync.problems.map((p) => p.code), 'the last attempt lists them for the Pages screen');
    assert.deepEqual(await readFile(selectionFile('a', 'docs')), selection);
    assert.deepEqual(await refs('a'), before, 'refs/preview.json byte-identical after the failed sync');
    assert.deepEqual((await client.get('/api/sites/a/release')).json.selections, releaseBefore.selections);

    // The engine still blocks the stale source's pages unless the accepted snapshot is named explicitly.
    const stale = (await client.get('/api/sites/a/release')).json;
    const docsId = stale.pages.find((p) => p.source === 'docs').pageId;
    const blocked = await run(client, 'a', '/publish', { pages: [docsId], expect: stale.expect });
    assert.equal(blocked.code, 'SOURCE_SYNC_REJECTED');
    assert.deepEqual(await refs('a'), before);
    const named = await run(client, 'a', '/publish', { pages: [docsId], expect: stale.expect, useSelected: ['docs'] });
    assert.equal(named.state, 'succeeded', JSON.stringify(named));
    before.live = await getBytes('a', 'refs/live.json');

    // A successful sync-then-preview: two separate steps; the preview records the new snapshot.
    await docs('r5', 'Docs v5.');
    const good = await run(client, 'a', '/preview', { pages: null, syncFirst: ['docs'] });
    assert.equal(good.state, 'succeeded', JSON.stringify(good));
    assert.deepEqual(good.steps.map((s) => [s.kind, s.state]), [['sync', 'succeeded'], ['preview', 'succeeded']]);
    // §8.2: the structured result, by page ID, against the previous preview (the docs page's text changed).
    assert.deepEqual(Object.keys(good.result.changes).sort(), ['added', 'affected', 'against', 'changed', 'deferred', 'removed']);
    assert.equal(good.result.changes.against, 'preview');
    assert.equal(good.result.changes.changed.length, 1, JSON.stringify(good.result.changes));
    assert.deepEqual([good.result.changes.added, good.result.changes.removed, good.result.changes.deferred], [[], [], []]);
    assert.deepEqual(await getBytes('a', 'refs/live.json'), before.live, 'live never changes without an explicit publish');
    const release = (await client.get('/api/sites/a/release')).json;
    assert.equal(release.preview.inputs.docs.revision, 'r5');
    assert.equal(release.preview.current, true);
  });

  test('«Preview this page»: the sync reads that page only, then only that page is previewed; syncPages needs pages', async () => {
    const before = (await client.get('/api/sites/a/release')).json;
    const docsId = before.pages.find((p) => p.source === 'docs').pageId;
    await docs('r6', 'Docs v6.');
    const job = await run(client, 'a', '/preview', { pages: [docsId], syncFirst: ['docs'], syncPages: true });
    assert.equal(job.state, 'succeeded', JSON.stringify(job));
    assert.deepEqual(job.steps.map((s) => [s.kind, s.state]), [['sync', 'succeeded'], ['preview', 'succeeded']]);
    assert.deepEqual(job.pages, [docsId]);
    const release = (await client.get('/api/sites/a/release')).json;
    assert.equal(release.preview.inputs.docs.revision, 'r6');
    const ref = JSON.parse(await getBytes('a', 'refs/preview.json'));
    const sr = JSON.parse(await getBytes('a', `preview/site-releases/${ref.site_release}.json`));
    assert.deepEqual([sr.preview_update, sr.operation.pages], ['selected', [docsId]], 'only this page was prepared');
    const bad = await client.post('/api/sites/a/preview', { pages: null, syncFirst: ['docs'], syncPages: true });
    assert.equal(bad.status, 400, bad.text);
  });

  test('pages fetched by an earlier sync wait for the preview, and the next preview counts them against the previous one', async () => {
    const before = (await client.get('/api/sites/a/release')).json;
    assert.deepEqual(before.waiting, { pages: 0, sources: [] }, 'nothing waits right after a preview');
    // A sync on its own (as the CLI's push or `source sync`): one page changed, one added; the preview is older.
    const items = [
      { nativeId: 'doc:a', path: '/docs/a', title: 'Doc A', body: 'Docs v6b.' },
      { nativeId: 'doc:b', path: '/docs/b', title: 'Doc B', body: 'A new doc.' },
    ];
    await writeFixturePages(path.join(project.root, 'a-docs'), { revision: 'r6b', token: SECRET, items });
    const sync = await run(client, 'a', '/sources/docs/sync', {});
    assert.equal(sync.state, 'succeeded', JSON.stringify(sync));
    const waiting = (await client.get('/api/sites/a/release')).json;
    assert.deepEqual(waiting.waiting, { pages: 2, sources: ['docs'] });
    assert.equal(waiting.pages.filter((p) => p.source === 'docs').length, 1, 'the new doc is not in the preview yet');
    // The preview's own sync finds nothing new; the result still counts what the preview gained.
    const job = await run(client, 'a', '/preview', { pages: null, syncFirst: ['docs'], scope: 'site' });
    assert.equal(job.state, 'succeeded', JSON.stringify(job));
    const { changed, added, removed, against } = job.result.changes;
    assert.deepEqual([changed.length, added.length, removed, against], [1, 1, [], 'preview'], JSON.stringify(job.result.changes));
    assert.deepEqual((await client.get('/api/sites/a/release')).json.waiting, { pages: 0, sources: [] });
  });

  test('`preview <page> --sync` on the command line: that page\'s source is synced for it, then only it is previewed', async () => {
    const docsId = (await client.get('/api/sites/a/release')).json.pages.find((p) => p.source === 'docs').pageId;
    await docs('r7', 'Docs v7.');
    const out = await cli('preview', [docsId], 'a', { sync: true });
    assert.equal(out.code, 0, JSON.stringify(out));
    assert.match(out.out, /Synced docs: \d+ file\(s\) read/);
    const ref = JSON.parse(await getBytes('a', 'refs/preview.json'));
    const sr = JSON.parse(await getBytes('a', `preview/site-releases/${ref.site_release}.json`));
    assert.deepEqual(sr.operation.pages, [docsId]);
    assert.equal((await client.get('/api/sites/a/release')).json.preview.inputs.docs.revision, 'r7');
    await assert.rejects(cli('preview', [], 'a', { sync: true }), /--sync syncs the pages you preview/);
  });

  test('a hanging sync: the server keeps answering, two tabs get the same job, cancel aborts it, the deadline bounds it', async () => {
    const tab2 = await signIn(admin);
    const first = await client.post('/api/sites/b/sources/slow/sync');
    assert.equal(first.status, 202);
    const second = await tab2.post('/api/sites/b/sources/slow/sync');
    assert.equal(second.json.job.id, first.json.job.id, 'coalesced per source');
    assert.equal(second.json.coalesced, true);
    const t0 = Date.now();
    assert.equal((await client.get('/api/project')).status, 200);
    assert.equal((await client.get('/api/sites/b/operations')).json.operations[0].state, 'running');
    assert.ok(Date.now() - t0 < 2000, 'the HTTP server is not blocked by a running sync');
    // Cancel once the plugin's scan really runs (it writes "<marker>.started"), so the abort reaches the plugin.
    const startedFile = path.join(project.root, 'b-marker.txt.started');
    for (const deadline = Date.now() + 20_000; !(await readFile(startedFile).catch(() => null)); ) {
      if (Date.now() > deadline) throw new Error('the hanging scan never started');
      await new Promise((r) => setTimeout(r, 50));
    }
    const cancelled = await tab2.post(`/api/sites/b/operations/${first.json.job.id}/cancel`);
    assert.equal(cancelled.status, 200);
    const done = await waitJob(client, 'b', first.json.job.id, 30_000);
    assert.equal(done.state, 'cancelled', JSON.stringify(done));
    assert.match(await readFile(path.join(project.root, 'b-marker.txt'), 'utf8'), /^aborted /, 'the plugin observed the abort');

    // Bounded: FOLIWAKE_ADMIN_SYNC_TIMEOUT_MS=4000 stops a sync nobody cancels.
    const started = Date.now();
    const timed = await run(client, 'b', '/sources/slow/sync');
    assert.notEqual(timed.state, 'succeeded');
    assert.ok(Date.now() - started < 30_000, `bounded (${Date.now() - started} ms)`);
    assert.equal((await client.post(`/api/sites/b/operations/${timed.id}/cancel`)).json.state, timed.state, 'cancelling a finished job changes nothing');
  });

  test('two admin processes on one configuration: concurrent syncs keep one consistent selection; a double publish commits once', async () => {
    const admin2 = await startAdmin(project.file, { env });
    stops.push(() => admin2.stop());
    const other = await signIn(admin2);
    await docs('r6', 'Docs v6.');
    const before = await refs('a');
    const [one, two] = await Promise.all([run(client, 'a', '/sources/docs/sync'), run(other, 'a', '/sources/docs/sync')]);
    assert.ok([one, two].every((j) => j.state === 'succeeded' || j.code === 'SOURCE_SUPERSEDED' || /not-selected|older/.test(j.message)), JSON.stringify([one, two]));
    assert.deepEqual(await refs('a'), before, 'refs untouched by both syncs');
    const selection = JSON.parse(await readFile(selectionFile('a', 'docs'), 'utf8'));
    assert.ok([one, two].some((j) => j.steps[0].snapshot === selection.snapshot));

    const preview = await run(client, 'a', '/preview', { pages: null });
    assert.equal(preview.state, 'succeeded', JSON.stringify(preview));
    const release = (await other.get('/api/sites/a/release')).json; // the other process sees the recorded snapshots
    assert.equal(release.preview.release, preview.result.siteRelease);
    assert.equal(release.preview.current, true);
    const page = release.pages.find((p) => p.source === 'docs').pageId;
    // Without the live release they saw (the dashboard names it, and then the second one is refused).
    const { live: _live, ...expect } = release.expect;
    const [p1, p2] = await Promise.all([
      run(client, 'a', '/publish', { pages: [page], expect }),
      run(other, 'a', '/publish', { pages: [page], expect }),
    ]);
    const states = [p1.result?.state, p2.result?.state].sort();
    assert.ok(states.includes('committed') || states.includes('done'), JSON.stringify([p1, p2]));
    assert.ok(states.every((s) => ['committed', 'done', 'noop'].includes(s)), JSON.stringify([p1, p2]));
    const body = (await getBytes('a', `blobs/sha256/${(await liveEntries('a'))['/docs/a'].body.replace('sha256:', '')}`)).toString('utf8');
    assert.match(body, /Docs v6\./);
  });
});
