// OPT-IN (FOLIWAKE_GDOCS_PACK_TEST=1): the REAL packed engine (`pnpm pack` of
// the repository root, prepack build included) and the REAL packed
// google-docs plugin, installed into a fresh deployment OUTSIDE the
// repository as a deployment installs them. Offline only (`pnpm install
// --offline` from the local pnpm store; a missing package fails the install).
// No staged substitute: a tarball without dist/ fails the test.
// Tarball installation is EXPERIMENTAL: the
// engine depends on its three shipped connectors, so the deployment gets all
// four `pnpm pack` tarballs plus pnpm overrides for the unpublished names
// (test/helpers/workspace-pack.js).
//
// 1. Install checks: exactly one copy of `foliwake`, the plugin resolves
//    `foliwake/plugin-api` to it (never to the repository), no link leaves the
//    deployment, the plugin uses the engine's exported constants.
// 2. End to end through the INSTALLED `foliwake` bin (needs the local
//    SeaweedFS on 127.0.0.1:8333 and openssl; skipped with a reason
//    otherwise): plugins → init → sync → unchanged resync → preview →
//    publish → an edit in (fake) Google → sync selects only the edited page
//    → unchanged resync → preview → publish, on a fresh foliwake-test-*
//    bucket; the live pages (text, a link to another Google document, an
//    image) are read through the installed engine's own origin.
//    Google is the fake of helpers.js behind a loopback HTTPS server
//    (loopback-google.js). The CLI processes reach it through a preload
//    written into the deployment (NODE_OPTIONS --import): for the Google
//    host names only, DNS answers 127.0.0.1 and HTTPS connects to the
//    loopback port with the test CA. Engine and plugin code are unchanged;
//    the source allows those names through operator.allowPrivateHosts.
//    NOT real Google: no real account, key or document is used.
//
// FOLIWAKE_GDOCS_PACK_EVIDENCE=<dir>: also writes the CLI commands and their
// JSON output there (no environment, no key material).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { installDeployment, packWorkspace, packedManifest } from '../../helpers/workspace-pack.js';
import { DOC_GUIDE, DOC_MIME, FOLDER, doc, guideState, makeGoogle, makeServiceAccount, para } from './helpers.js';
import { startLoopbackGoogle } from './loopback-google.js';
import { makeProject } from '../../publish/sites-helpers.js';
import { deleteTestBucket } from '../../store/helpers.js';

const run = promisify(execFile);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const enabled = process.env.FOLIWAKE_GDOCS_PACK_TEST === '1';
const EVIDENCE = process.env.FOLIWAKE_GDOCS_PACK_EVIDENCE ?? null;

const listTar = async (file) => (await run('tar', ['tzf', file], { maxBuffer: 64 << 20 })).stdout.split('\n');
const evidence = async (name, text) => {
  if (!EVIDENCE) return;
  await mkdir(EVIDENCE, { recursive: true });
  await appendFile(path.join(EVIDENCE, name), text);
};

const install = {};

describe('packed engine + packed google-docs plugin in a separate offline deployment', { skip: enabled ? false : 'opt-in: FOLIWAKE_GDOCS_PACK_TEST=1 (packs, installs offline from the pnpm store)', timeout: 600_000 }, () => {
  before(async () => {
    install.work = await realpath(await mkdtemp(path.join(os.tmpdir(), 'foliwake-gdocs-pack-')));
    assert.ok(!install.work.startsWith(REPO + path.sep), 'outside the repository');
    const tarballs = await packWorkspace(path.join(install.work, 'tarballs'));
    install.plugin = tarballs['@foliwake/google-docs'];
    install.engine = tarballs.foliwake;
    const engineFiles = await listTar(install.engine);
    for (const f of ['package/dist/sources/plugin-api.js', 'package/dist/cli/main.js', 'package/dist/.build-stamp', 'package/src/cli/foliwake.js', 'package/foliwake.plugins.json', 'package/LICENSE']) assert.ok(engineFiles.includes(f), `the real engine tarball contains ${f}`);
    assert.ok((await listTar(install.plugin)).includes('package/LICENSE'), 'the plugin tarball carries its LICENSE');
    assert.equal((await packedManifest(install.plugin)).peerDependencies.foliwake, (await packedManifest(install.engine)).version, 'pnpm pack rewrote workspace:*');
    install.project = path.join(install.work, 'deployment');
    await installDeployment(install.project, 'gdocs-deployment', tarballs, ['foliwake', '@foliwake/google-docs']);
    install.engineDir = await realpath(path.join(install.project, 'node_modules', 'foliwake'));
    install.bin = path.join(install.project, 'node_modules', '.bin', 'foliwake');
    await evidence('install.txt', `engine tarball: ${path.basename(install.engine)} (${engineFiles.filter(Boolean).length} entries)\nplugin tarball: ${path.basename(install.plugin)}\ninstalled engine: ${path.relative(install.project, install.engineDir)}\n`);
  });
  after(() => (install.work ? rm(install.work, { recursive: true, force: true }) : undefined));

  test('one foliwake, the plugin resolves to it, no link leaves the deployment', async (t) => {
    const check = `
      import assert from 'node:assert/strict';
      import { readdirSync, readFileSync, realpathSync } from 'node:fs';
      import { createRequire } from 'node:module';
      import path from 'node:path';
      const root = realpathSync(process.cwd());
      const found = new Set(); const outside = [];
      const walk = (dir, depth) => { if (depth > 14) return; let es; try { es = readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of es) { const p = path.join(dir, e.name);
          if (e.isSymbolicLink()) { const t = realpathSync(p); if (!t.startsWith(root + path.sep)) outside.push(t); }
          else if (e.name === 'package.json') { try { if (JSON.parse(readFileSync(p, 'utf8')).name === 'foliwake') found.add(realpathSync(dir)); } catch {} }
          else if (e.isDirectory()) walk(p, depth + 1); } };
      walk(path.join(root, 'node_modules'), 0);
      assert.equal(found.size, 1, 'exactly one copy of foliwake: ' + [...found].join(', '));
      assert.deepEqual(outside, [], 'no link leaves the deployment');
      const [only] = found;
      const pluginDir = realpathSync(path.join(root, 'node_modules', '@foliwake', 'google-docs'));
      const fromPlugin = realpathSync(createRequire(path.join(pluginDir, 'dist', 'http.js')).resolve('foliwake/plugin-api'));
      assert.ok(fromPlugin.startsWith(only + path.sep), 'the plugin resolves foliwake/plugin-api to the one copy');
      assert.ok(fromPlugin.startsWith(root + path.sep));
      const api = await import('foliwake/plugin-api');
      const plugin = await import('@foliwake/google-docs');
      const http = await import(path.join(pluginDir, 'dist', 'http.js'));
      assert.equal(plugin.descriptor.id, 'google-docs');
      const failure = await http.failureFor({ logger: { warn() {} } }, new Response(null, { status: 429 }), 'probe');
      assert.equal(failure.code, 'SOURCE_RATE_LIMITED');
      assert.equal(failure.retryAfterMs, api.DEFAULT_RATE_LIMIT_BACKOFF_MS);
      console.log(JSON.stringify({ copies: found.size, resolved: path.relative(root, fromPlugin) }));`;
    await writeFile(path.join(install.project, 'check.mjs'), check);
    const { stdout } = await run(process.execPath, ['check.mjs'], { cwd: install.project });
    const result = JSON.parse(stdout.trim().split('\n').at(-1));
    assert.equal(result.copies, 1);
    assert.match(result.resolved, /^node_modules\/\.pnpm\/foliwake@[^/]+\/node_modules\/foliwake\/dist\/sources\/plugin-api\.js$/);
    t.diagnostic(`plugin resolves foliwake/plugin-api to ${result.resolved}`);
    await evidence('install.txt', `install check: ${stdout.trim()}\n`);
  });

  test('installed bin: sync → preview → publish, an edit and unchanged resyncs, against a loopback fake Google', async (t) => {
    const s3 = await fetch('http://127.0.0.1:8333', { signal: AbortSignal.timeout(2000) }).then(() => true, () => false);
    const openssl = await run('openssl', ['version']).then(() => true, () => false);
    if (!s3 || !openssl) {
      t.skip(!s3 ? 'the local SeaweedFS (127.0.0.1:8333) is not reachable' : 'openssl is not available');
      return;
    }
    const SITE = 'gdocs-pack-e2e';
    const HOST = `${SITE}.localhost`;
    const DOC_LINKS = '1LinksDocDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD';
    const guideUrl = `https://docs.google.com/document/d/${DOC_GUIDE}/edit`;
    const sa = makeServiceAccount();
    const state = guideState();
    state.files[DOC_LINKS] = { name: 'Links', mimeType: DOC_MIME, version: '5', parents: [FOLDER] };
    state.docs[DOC_LINKS] = doc(DOC_LINKS, 'Links', [para(['Links\n'], 'TITLE'), para(['See ', { textRun: { content: 'the guide', textStyle: { link: { url: guideUrl } } } }, '.\n'])]);
    const google = makeGoogle(state, sa);
    const server = await startLoopbackGoogle(google.fetch);
    const project = await makeProject({ ids: [SITE], buckets: { [SITE]: `foliwake-test-gdocs-pack-${randomBytes(4).toString('hex')}` } });
    let origin = null;
    t.after(async () => {
      if (origin) await new Promise((resolve) => origin.close(resolve));
      await server.close();
      await deleteTestBucket(project.site(SITE).store).catch(() => {});
      await project.cleanup();
    });

    // The deployment's registry file and the network preload (test-only routing of the Google names).
    const registryFile = path.join(install.project, 'foliwake.plugins.json');
    await writeFile(registryFile, JSON.stringify({ version: 1, plugins: [{ package: '@foliwake/google-docs' }] }, null, 2));
    const caFile = path.join(install.project, 'google-test-ca.pem');
    await writeFile(caFile, server.ca);
    const preload = path.join(install.project, 'google-loopback-route.mjs');
    await writeFile(
      preload,
      `// TEST-ONLY network routing for the loopback fake Google (see pack-install.test.js).
import dnsPromises from 'node:dns/promises';
import https from 'node:https';
import { readFileSync } from 'node:fs';
const { port, caFile } = JSON.parse(process.env.FOLIWAKE_TEST_GOOGLE_ROUTE);
const ca = readFileSync(caFile, 'utf8');
const routed = (h) => { h = String(h).toLowerCase().replace(/\\.$/, ''); return ['oauth2.googleapis.com', 'www.googleapis.com', 'docs.googleapis.com'].includes(h) || h.endsWith('.googleusercontent.com'); };
const lookup = dnsPromises.lookup;
dnsPromises.lookup = (host, ...rest) => (routed(host) ? Promise.resolve([{ address: '127.0.0.1', family: 4 }]) : lookup(host, ...rest));
const request = https.request;
https.request = function (...args) {
  const o = args.find((a) => a !== null && typeof a === 'object' && !(a instanceof URL));
  if (o && routed(o.hostname ?? o.host ?? '')) { o.port = port; o.ca = ca; }
  return request.apply(this, args);
};
`,
    );

    const config = JSON.parse(await readFile(project.file, 'utf8'));
    config.sites = config.sites.map(({ sources: _content, ...site }) => ({
      ...site,
      sources: [
        {
          id: 'guides',
          plugin: 'google-docs',
          owns: ['/guides'],
          settings: { auth: 'service-account', folderId: FOLDER, pages: [{ documentId: DOC_GUIDE, path: '/guides/getting-started', lang: 'en' }, { documentId: DOC_LINKS, path: '/guides/links', lang: 'en' }] },
          credentials: { serviceAccountKey: 'GDOCS_PACK_E2E_SA_KEY' },
          operator: { allowPrivateHosts: ['oauth2.googleapis.com', 'www.googleapis.com', 'docs.googleapis.com', 'lh7-rt.googleusercontent.com'] },
        },
      ],
    }));
    await writeFile(project.file, JSON.stringify(config, null, 2));
    const env = {
      ...process.env,
      FOLIWAKE_PLUGINS: registryFile,
      FOLIWAKE_CONFIG: project.file,
      FOLIWAKE_SETTLE_DELAY_MS: '20',
      FOLIWAKE_TEST_GOOGLE_ROUTE: JSON.stringify({ port: server.port, caFile }),
      GDOCS_PACK_E2E_SA_KEY: sa.json,
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      NODE_NO_WARNINGS: '1',
    };
    const secrets = [sa.key.private_key.split('\n')[1], 'ya29.'];
    const outputs = [];
    async function cli(...args) {
      const full = [...args, ...(args[1] === 'plugins' ? [] : ['--site', SITE]), '--json'];
      let code = 0;
      let stdout;
      let stderr;
      try {
        ({ stdout, stderr } = await run(install.bin, full, { cwd: project.root, env, maxBuffer: 64 << 20 }));
      } catch (error) {
        ({ stdout = '', stderr = '' } = error);
        code = error.code;
      }
      outputs.push(stdout, stderr);
      await evidence('cli.txt', `$ foliwake ${full.join(' ')}\n# exit ${code}\n${stdout}${stderr ? `# stderr\n${stderr}` : ''}\n`);
      let json = null;
      try {
        json = stdout.trim() ? JSON.parse(stdout) : null;
      } catch {}
      return { code, json, stderr: `${stdout}${stderr}` };
    }
    const { createS3Store } = await import(pathToFileURL(path.join(install.engineDir, 'dist', 'store', 'index.js')).href);
    const { startSitesOrigin } = await import(pathToFileURL(path.join(install.engineDir, 'dist', 'origin', 'server.js')).href);
    const store = createS3Store(project.site(SITE).store);
    const refs = async (channel) => {
      const got = await store.get(`refs/${channel}.json`);
      return got.status === 'ok' ? JSON.parse(Buffer.from(got.body).toString('utf8')) : null;
    };
    const sync = async () => {
      const r = await cli('source', 'sync');
      const one = r.json?.result?.results?.[0];
      assert.ok(one, r.stderr);
      return one;
    };
    const reviewed = async (ids) => {
      const preview = await cli('preview', ...ids);
      assert.equal(preview.code, 0, preview.stderr);
      const published = await cli('publish', ...ids, '--expect', (await refs('preview')).site_release);
      assert.equal(published.code, 0, published.stderr);
      assert.equal(published.json.state, 'done', JSON.stringify(published.json)); // no cache configured: done (not committed)
    };

    const plugins = await cli('source', 'plugins');
    assert.equal(plugins.code, 0, plugins.stderr);
    const listed = plugins.json.plugins.find((p) => p.id === 'google-docs');
    assert.ok(listed, JSON.stringify(plugins.json));
    assert.equal(listed.package, '@foliwake/google-docs');
    assert.equal(listed.compatible, true);
    assert.deepEqual(plugins.json.problems, []);

    assert.equal((await cli('code', 'prepare')).code, 0);
    const first = await sync();
    assert.equal(first.status, 'selected', JSON.stringify(first));
    assert.equal(first.items.length, 2);
    const pages = Object.fromEntries(first.items.map((i) => [i.document, i]));
    assert.equal(await refs('preview'), null, 'sync changes neither preview nor live');
    assert.equal((await sync()).status, 'unchanged', 'a resync without Google changes selects nothing new');

    await reviewed(first.items.map((i) => i.page_id));
    origin = await startSitesOrigin({ channel: 'live', port: 0, sites: [{ id: SITE, store, liveHosts: [HOST], previewBaseHost: `preview.${HOST}`, defaultBranch: 'main' }], log() {} });
    const get = (pathname) =>
      new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: origin.address().port, path: pathname, headers: { host: HOST } }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'] ?? '', body: Buffer.concat(chunks) }));
        });
        req.on('error', reject);
        req.end();
      });
    const html = async (pathname) => {
      const res = await get(pathname);
      assert.equal(res.status, 200, pathname);
      return res.body.toString('utf8');
    };
    const guide = await html('/guides/getting-started');
    assert.match(guide, /<h1>Getting started<\/h1>/);
    assert.match(guide, /<strong>guide<\/strong>/);
    const img = /<img src="(\/media\/[0-9a-f]{64}\.jpg)"[^>]*alt="A road through the countryside"/.exec(guide);
    assert.ok(img, 'the document image is a published media file with its alt text');
    const image = await get(img[1]);
    assert.equal(image.status, 200);
    assert.match(image.type, /^image\/jpeg/);
    assert.doesNotMatch(guide, /googleusercontent|PRIVATE/, 'no temporary Google access URL reaches the HTML');
    const links = await html('/guides/links');
    assert.ok(links.includes(`<a href="${guideUrl}">the guide</a>`), 'a link to another Google document is kept as its Google URL');

    // An edit in Google: new text and a new Drive version of the guide only.
    const docBefore = state.docs[DOC_GUIDE];
    state.docs[DOC_GUIDE] = JSON.parse(JSON.stringify(docBefore).replace('A second line', 'An edited second line'));
    state.files[DOC_GUIDE] = { ...state.files[DOC_GUIDE], version: String(Number(state.files[DOC_GUIDE].version) + 1) };
    const edited = await sync();
    assert.equal(edited.status, 'selected', JSON.stringify(edited));
    const changed = edited.items.filter((i) => pages[i.document]?.digest !== i.digest).map((i) => i.document);
    assert.equal(changed.length, 1, `only the edited page changes: ${JSON.stringify(changed)}`);
    assert.equal((await sync()).status, 'unchanged', 'a resync after the edit selects nothing new');
    assert.doesNotMatch(await html('/guides/getting-started'), /An edited second line/, 'sync never changes live');
    await reviewed(edited.items.filter((i) => changed.includes(i.document)).map((i) => i.page_id));
    assert.match(await html('/guides/getting-started'), /An edited second line/);
    assert.equal(await html('/guides/links'), links, 'the unedited page is unchanged');

    const hosts = new Set(server.hits.map((h) => h.host));
    for (const h of ['oauth2.googleapis.com', 'www.googleapis.com', 'docs.googleapis.com', 'lh7-rt.googleusercontent.com']) assert.ok(hosts.has(h), `the installed plugin reached ${h} (loopback)`);
    for (const out of outputs) for (const secret of secrets) assert.ok(!out.includes(secret), 'no key material or access token in CLI output');
    await evidence('cli.txt', `# loopback Google requests: ${server.hits.length}; hosts ${[...hosts].sort().join(', ')}\n`);
  });
});
