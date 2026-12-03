// End to end on an ISOLATED test site: a fresh foliwake-test-* bucket on the
// local SeaweedFS (127.0.0.1:8333), its own state directory and its own
// configuration (makeProject), the git-markdown package installed and
// registered through foliwake.plugins.json, a GitHub repository on the forge
// emulator.
//
//   sync (engine coordinator + acquisition; the emulator is reachable only
//   through the TEST-ONLY seam, which the CLI and the admin server cannot
//   set) → preview → publish (the CLI command layer, in-process) → assertions
//   on refs/live.json, the content release and the HTML a `foliwake serve
//   live` process serves;
//   a repeated sync with no upstream change (unchanged, one request);
//   an update of one page (only that page changes; request and byte counts),
//   previewed and published through the admin API of a `foliwake admin`
//   process.
//
// Skipped (not failed) when SeaweedFS is not reachable or FOLIWAKE_SKIP_STORE=1.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { runCommand } from '../../../dist/cli/commands.js';
import { codePrepareThroughCore } from '../../helpers/core-sync.js';
import { publishedPagesReader } from '../../../dist/operations/site-content.js';
import { loadProjectConfig } from '../../../dist/sites/config.js';
import { HostLedger } from '../../../dist/sources/acquisition/ledger.js';
import { syncSources } from '../../../dist/sources/coordinator.js';
import { loadRegistry } from '../../../dist/sources/registry.js';
import { createS3Store } from '../../../dist/store/index.js';
import { signIn, startAdmin } from '../../admin/helpers.js';
import { makeProject } from '../../publish/sites-helpers.js';
import { ROAD } from '../../sources/helpers.js';
import { deleteTestBucket } from '../../store/helpers.js';
import { startForge, perHost } from './forge.js';
import { REPO, installPlugin, page } from './helpers.js';

const reachable = await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
const skip = process.env.FOLIWAKE_SKIP_STORE === '1' || !reachable ? 'local SeaweedFS not reachable or FOLIWAKE_SKIP_STORE=1' : false;
const SITE = 'gm';
const PROJECT = 'acme/handbook';
const CLI = path.join(REPO, 'src/cli/foliwake.js');

const freePort = () => new Promise((resolve) => {
  const server = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});
/** GET with an explicit Host header (fetch cannot set it). */
const get = (port, host, p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: p, headers: { Host: host } }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
  }).on('error', reject);
});

describe('git-markdown end to end on an isolated SeaweedFS site', { skip }, () => {
  let project;
  let forge;
  let registry;
  let registryFile;
  let road;
  const stops = [];

  const store = () => createS3Store(project.site(SITE).store);
  async function getBytes(key) {
    const got = await store().get(key);
    return got.status === 'ok' ? got.body : null;
  }
  async function liveEntries() {
    const ref = JSON.parse(await getBytes('refs/live.json'));
    const sr = JSON.parse(await getBytes(`site-releases/${ref.site_release}.json`));
    return { ref, entries: JSON.parse(await getBytes(`content-releases/${sr.content_release}.json`)).entries };
  }
  const blob = async (digest) => (await getBytes(`blobs/sha256/${digest.replace('sha256:', '')}`)).toString('utf8');
  async function cli(name, args, extra = {}) {
    const lines = [];
    const log = console.log;
    console.log = (...v) => lines.push(v.join(' '));
    try {
      const code = await runCommand({ name, args, options: { config: project.file, site: SITE, json: true, ...extra } });
      return { code, json: lines.length ? JSON.parse(lines.join('\n')) : null };
    } finally {
      console.log = log;
    }
  }
  // Sync as the CLI does (the site from the configuration file, the store's published pages), plus the TEST-ONLY seam.
  async function sync() {
    const loaded = await loadProjectConfig({ file: project.file, env: process.env });
    const site = loaded.sites.get(SITE);
    const [result] = await syncSources(site, ['docs'], { registry, publishedPages: publishedPagesReader(site), hostLedger: new HostLedger({ dir: null }), testSeams: { acquisition: forge.seam }, acquisition: { idleMs: 5000 }, minFreeBytes: 0 });
    return result;
  }
  async function startServe() {
    const port = await freePort();
    const child = spawn(process.execPath, [CLI, 'serve', 'live', '--port', String(port)], { env: { ...process.env, FOLIWAKE_CONFIG: project.file }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stderr.on('data', (d) => (out += d));
    await new Promise((resolve, reject) => {
      child.stdout.on('data', (d) => {
        out += d;
        if (new RegExp(`Live\\s+${SITE}\\s+http`).test(out)) resolve();
      });
      child.once('exit', (code) => reject(new Error(`serve exited with ${code}: ${out}`)));
    });
    const stop = () => new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
      child.kill('SIGTERM');
    });
    stops.push(stop);
    return { port, stop };
  }

  before(async () => {
    project = await makeProject({ ids: [SITE] });
    assert.ok(project.site(SITE).store.bucket.startsWith('foliwake-test-'), 'a fresh test bucket');
    ({ registryFile } = await installPlugin(project.root));
    process.env.FOLIWAKE_PLUGINS = registryFile;
    process.env.FOLIWAKE_SETTLE_DELAY_MS = '20';
    registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: registryFile } });
    assert.deepEqual(registry.problems, []);
    road = await readFile(ROAD);
    forge = await startForge();
    await forge.repos.create(PROJECT, {
      'handbook/index.md': page('handbook', 'Handbook', 'Welcome to the handbook.\n\n![Road](images/road.jpg)', { path: '/docs' }),
      'handbook/guide/intro.md': page('intro', 'Intro', 'Intro v1.', { path: '/docs/intro' }),
      'handbook/guide/setup.md': page('setup', 'Setup', 'Setup steps.', { path: '/docs/setup' }),
      'handbook/images/road.jpg': road,
      'handbook/.drafts/wip.md': page('wip', 'Draft', 'not published', { path: '/docs/wip' }),
      'README.md': 'outside the folder\n',
    });
    const config = JSON.parse(await readFile(project.file, 'utf8'));
    config.sites = config.sites.map((site) => ({
      ...site,
      sources: [
        { id: 'content', plugin: 'local-markdown', owns: ['=/', '/help', '/questions'], settings: { root: site.sources[0].settings.root } },
        { id: 'docs', plugin: 'git-markdown', owns: ['/docs'], settings: { repository: `https://github.com/${PROJECT}`, branch: 'main', subfolder: 'handbook' } },
      ],
    }));
    await writeFile(project.file, JSON.stringify(config, null, 2));
  });

  after(async () => {
    for (const stop of stops) await stop();
    delete process.env.FOLIWAKE_PLUGINS;
    delete process.env.FOLIWAKE_SETTLE_DELAY_MS;
    await forge?.close();
    if (!project) return;
    await deleteTestBucket(project.site(SITE).store);
    await project.cleanup();
  });

  test('sync → preview → publish: refs/live.json and the served HTML carry the Git pages; repeated sync is unchanged; a one-page update changes only that page (admin API)', async () => {
    assert.equal((await codePrepareThroughCore({ configFile: project.file, site: SITE })).code, 0);
    assert.equal(await getBytes('refs/live.json') !== null, true, 'init wrote the first live release');
    const liveBeforeSync = await getBytes('refs/live.json');
    const previewBeforeSync = await getBytes('refs/preview.json');

    // 1. Sync: selected, refs untouched.
    const m1 = forge.mark();
    const first = await sync();
    assert.equal(first.status, 'selected', `${first.code}: ${first.message} ${JSON.stringify(first.diagnostics)}`);
    assert.deepEqual(first.items.map((i) => i.document).sort(), ['guide/intro.md', 'guide/setup.md', 'index.md']);
    const firstTraffic = forge.since(m1);
    assert.deepEqual(await getBytes('refs/live.json'), liveBeforeSync, 'sync never changes refs/live.json');
    assert.deepEqual(await getBytes('refs/preview.json'), previewBeforeSync, 'sync never changes refs/preview.json');
    const ids = Object.fromEntries(first.items.map((i) => [i.document, i.page_id]));

    // 2. Preview → 3. publish (the reviewed preview) through the CLI command layer.
    const pages = Object.values(ids);
    const preview = await cli('preview', pages);
    assert.equal(preview.code, 0, JSON.stringify(preview.json));
    assert.deepEqual(await getBytes('refs/live.json'), liveBeforeSync, 'preview never changes refs/live.json');
    const previewRelease = JSON.parse(await getBytes('refs/preview.json')).site_release;
    const published = await cli('publish', pages, { expect: previewRelease });
    assert.equal(published.code, 0, JSON.stringify(published.json));
    assert.equal(published.json.state, 'done', JSON.stringify(published.json));
    const live1 = await liveEntries();
    assert.notDeepEqual(await getBytes('refs/live.json'), liveBeforeSync);
    for (const [p, doc] of [['/docs', 'index.md'], ['/docs/intro', 'guide/intro.md'], ['/docs/setup', 'guide/setup.md']]) {
      assert.ok(live1.entries[p], `${p} is live: ${Object.keys(live1.entries)}`);
      assert.equal(live1.entries[p].page_id, ids[doc], p);
    }
    assert.equal(live1.entries['/docs/wip'], undefined, 'a hidden draft is never published');
    assert.match(await blob(live1.entries['/docs/intro'].body), /Intro v1\./);

    // Served HTML (a real `foliwake serve live` process on the bucket).
    const serve = await startServe();
    const host = `${SITE}.localhost`;
    const docsPage = await get(serve.port, host, '/docs');
    assert.equal(docsPage.status, 200, docsPage.body.toString());
    const html = docsPage.body.toString('utf8');
    assert.match(html, /<h1[^>]*>Handbook<\/h1>/);
    assert.match(html, /Welcome to the handbook\./);
    const img = /<img[^>]+src="([^"]+)"/.exec(html);
    assert.ok(img, 'the page has its image');
    const image = await get(serve.port, host, img[1]);
    assert.equal(image.status, 200, img[1]);
    assert.match(String(image.headers['content-type']), /^image\//);
    const intro1 = await get(serve.port, host, '/docs/intro');
    assert.match(intro1.body.toString('utf8'), /Intro v1\./);
    const setup1 = await get(serve.port, host, '/docs/setup');

    // 4. Repeated sync, nothing changed upstream: no new snapshot, one request.
    const m2 = forge.mark();
    const again = await sync();
    assert.equal(again.status, 'unchanged', `${again.code}: ${again.message}`);
    assert.equal(again.snapshot, first.snapshot);
    const idle = forge.since(m2);
    assert.deepEqual(perHost(idle.requests), { 'github.com': 1 });

    // 5. One page changes upstream: sync → only that page differs.
    await forge.repos.commit(PROJECT, { 'handbook/guide/intro.md': page('intro', 'Intro', 'Intro v2, updated.', { path: '/docs/intro' }) });
    const m3 = forge.mark();
    const updated = await sync();
    assert.equal(updated.status, 'selected', `${updated.code}: ${updated.message}`);
    const update = forge.since(m3);
    assert.equal(updated.acquisition.downloaded, 1);
    const digests = new Map(first.items.map((i) => [i.document, i.digest]));
    assert.deepEqual(updated.items.filter((i) => digests.get(i.document) !== i.digest).map((i) => i.document), ['guide/intro.md']);
    assert.ok(update.requests.length <= 6 && update.bytes < firstTraffic.bytes, JSON.stringify({ update: update.requests.length, bytes: update.bytes, first: firstTraffic.bytes }));
    console.log(`# e2e traffic: first sync ${firstTraffic.requests.length} req / ${firstTraffic.bytes} B; unchanged ${idle.requests.length} req / ${idle.bytes} B; one-page update ${update.requests.length} req / ${update.bytes} B ${JSON.stringify(perHost(update.requests))}`);

    // 6. Preview and publish the update through the admin API (a `foliwake admin` process on the same configuration).
    const admin = await startAdmin(project.file, { env: { FOLIWAKE_PLUGINS: registryFile, FOLIWAKE_SETTLE_DELAY_MS: '20' } });
    stops.push(() => admin.stop());
    const client = await signIn(admin);
    const view = (await client.get(`/api/sites/${SITE}`)).json;
    const docsView = view.sources.find((s) => s.id === 'docs');
    assert.equal(docsView.plugin, 'git-markdown');
    assert.equal(docsView.latestAttempt.status, 'selected', JSON.stringify(docsView));
    const wait = async (id) => {
      for (;;) {
        const got = await client.get(`/api/sites/${SITE}/operations/${id}`);
        assert.equal(got.status, 200, got.text);
        if (got.json.state !== 'running') return got.json;
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    const run = async (route, body) => {
      const started = await client.post(`/api/sites/${SITE}${route}`, body);
      assert.equal(started.status, 202, started.text);
      return wait(started.json.job.id);
    };
    const adminPreview = await run('/preview', { pages: [ids['guide/intro.md']] });
    assert.equal(adminPreview.state, 'succeeded', JSON.stringify(adminPreview));
    const release = (await client.get(`/api/sites/${SITE}/release`)).json;
    assert.equal(release.preview.inputs.docs.snapshot, updated.snapshot);
    const adminPublish = await run('/publish', { pages: [ids['guide/intro.md']], expect: release.expect });
    assert.equal(adminPublish.state, 'succeeded', JSON.stringify(adminPublish));
    const live2 = await liveEntries();
    for (const p of Object.keys(live1.entries)) {
      if (p === '/docs/intro') assert.notDeepEqual(live2.entries[p], live1.entries[p], p);
      else assert.deepEqual(live2.entries[p], live1.entries[p], `${p} unchanged`);
    }
    assert.deepEqual(Object.keys(live2.entries).sort(), Object.keys(live1.entries).sort());
    const intro2 = await get(serve.port, host, '/docs/intro');
    assert.match(intro2.body.toString('utf8'), /Intro v2, updated\./);
    assert.ok((await get(serve.port, host, '/docs/setup')).body.equals(setup1.body), 'an unrelated page is served byte-identical');
  });
});
