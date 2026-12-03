// The isolated demo stack of the Drupal editor integration (TEST ONLY):
//
//   browser ─► Drupal container :18889 (module mounted, ONE PHP worker)
//                 │ Drupal backend → engine     ─► engine proxy :18890 ─► integration server :18891 (child process)
//   integration server ─► source proxy  ─► Drupal   (the Drupal connector's baseUrl: JSON:API + file bytes)
//                      ─► fresh proxy   ─► Drupal   (the freshness endpoint)
//                      ─► purge proxy   ─► Varnish  (BAN; the publisher's purger)
//   reads ─► Varnish foliwake-test-de-varnish-<rand> ─► live origin (in this process) ─► bucket foliwake-test-de-<rand>
//
// Every proxy passes through by default and is driven by the scenarios.
// Secrets are read from ~/.foliwake-demo/drupal-editor/secrets.env and the
// generated review/purge tokens live in memory and in the child's
// environment only; nothing here prints them.
import { execFile, spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { readFileSync, createWriteStream } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { startProxy, startTcpProxy } from './proxy.mjs';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const run = promisify(execFile);

export const DRUPAL_PORT = 18889;
export const DRUPAL = `http://127.0.0.1:${DRUPAL_PORT}`;
export const ENGINE_PROXY_PORT = 18890; // what the Drupal container calls (host.docker.internal:18890)
export const ENGINE_PORT = 18891;
export const LIVE_HOST = 'a.localhost';
export const STATE_DIR = process.env.FOLIWAKE_DEMO_STATE_DIR ?? path.join(os.homedir(), '.foliwake-demo', 'drupal-editor');
export const VARNISH_IMAGE = 'varnish:9.0.4';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The bytes between `<main>\n` and `\n</main>` (the release body; the review toolbar is outside). */
export function mainBytes(html) {
  const text = Buffer.isBuffer(html) ? html.toString('utf8') : html;
  const open = text.indexOf('<main>\n');
  const close = text.lastIndexOf('\n</main>');
  if (open < 0 || close < open) return null;
  return Buffer.from(text.slice(open + '<main>\n'.length, close), 'utf8');
}

function readSecrets() {
  const text = readFileSync(path.join(STATE_DIR, 'secrets.env'), 'utf8');
  return Object.fromEntries(text.trim().split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}

export const drupalContainer = () => readFileSync(path.join(STATE_DIR, 'container'), 'utf8').trim();

/** drush in the isolated container (output returned, never printed by this module). */
export async function drush(...args) {
  const { stdout } = await run('docker', ['exec', '-w', '/opt/drupal', drupalContainer(), 'vendor/bin/drush', ...args], { maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

/** PHP evaluated by drush php:eval; returns stdout. */
export const drupalPhp = (code) => drush('php:eval', code);

/** GET through Varnish with the live Host (a fresh connection each time). */
export function viaVarnish(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers: { host: LIVE_HOST, 'accept-encoding': 'identity' }, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('timeout')));
    req.end();
  });
}

async function startVarnish({ backendPort, purgeToken, log }) {
  const { renderSitesVcl } = await import(`${REPO}/dist/cdn/varnish.js`);
  const vcl = await renderSitesVcl({ backendPort, sites: [{ id: 'a', hosts: [LIVE_HOST], purgeToken }] });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'foliwake-de-varnish-'));
  await writeFile(path.join(dir, 'default.vcl'), vcl);
  const name = `foliwake-test-de-varnish-${randomBytes(4).toString('hex')}`;
  await run('docker', ['run', '-d', '--name', name, '--label', 'foliwake-test=drupal-editor-demo', '-p', '127.0.0.1:0:80', '--add-host', 'host.docker.internal:host-gateway', '-v', `${dir}/default.vcl:/etc/varnish/default.vcl:ro`, VARNISH_IMAGE]);
  let port;
  for (let i = 0; i < 80 && !port; i++) {
    try {
      port = Number((await run('docker', ['port', name, '80/tcp'])).stdout.trim().split('\n')[0].split(':').pop());
    } catch {
      await sleep(250);
    }
  }
  if (!port) throw new Error(`Varnish ${name} did not start`);
  for (let i = 0; i < 80; i++) {
    try {
      await viaVarnish(port, '/__cache-probe');
      break;
    } catch {
      await sleep(250);
    }
  }
  log(`varnish ${name} on 127.0.0.1:${port}`);
  return {
    name,
    port,
    dir,
    stop: () => run('docker', ['stop', '-t', '1', name]),
    start: () => run('docker', ['start', name]),
    remove: async () => {
      await run('docker', ['rm', '-f', name]).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/**
 * `extraSources` (preview-preserve demo): further sources of site "a" besides the Drupal
 * connector — the community fixture-pages plugin (test/sources/fixtures/community-plugin, a
 * FIXTURE standing in for Google Docs / Git Markdown) reading `<project>/<id>/pages.json`;
 * `[{ id, owns }]`. Write the pages with `s.writeExtra(id, items, revision)`.
 */
export async function createStack({ scratch, log = (line) => process.stdout.write(`${line}\n`), extraSources = [], env: extraEnv = {} }) {
  const s = { scratch, log, cleanups: [] };
  const secrets = readSecrets();
  if (!secrets.FOLIWAKE_SERVICE_TOKEN || !secrets.FOLIWAKE_FRESHNESS_TOKEN) throw new Error(`secrets missing in ${STATE_DIR}/secrets.env`);
  s.reviewUser = 'reviewer';
  s.reviewPassword = randomBytes(16).toString('hex');
  const purgeToken = randomBytes(24).toString('hex');
  s.serviceToken = secrets.FOLIWAKE_SERVICE_TOKEN;

  // Proxies (targets filled in once the upstreams exist).
  s.sourceProxy = await startProxy({ name: 'source', targetPort: DRUPAL_PORT });
  s.freshProxy = await startProxy({ name: 'fresh', targetPort: DRUPAL_PORT });
  s.purgeProxy = await startTcpProxy({ name: 'purge' });
  s.engineProxy = await startProxy({ name: 'engine', targetPort: ENGINE_PORT, port: ENGINE_PROXY_PORT });
  s.cleanups.push(() => Promise.all([s.sourceProxy.close(), s.freshProxy.close(), s.purgeProxy.close(), s.engineProxy.close()]));

  // Project: one site "a", the real Drupal connector, a fresh foliwake-test-* bucket.
  const { makeProject } = await import(`${REPO}/test/publish/sites-helpers.js`);
  s.bucket = `foliwake-test-de-${randomBytes(4).toString('hex')}`;
  const project = await makeProject({ ids: ['a'], buckets: { a: s.bucket } });
  s.projectRoot = project.root;
  const modules = path.join(project.root, 'node_modules');
  await mkdir(path.join(modules, '@foliwake'), { recursive: true });
  await cp(path.join(REPO, 'plugins', 'drupal'), path.join(modules, '@foliwake', 'drupal'), { recursive: true });
  await symlink(REPO, path.join(modules, 'foliwake'), 'dir');
  await symlink(path.join(REPO, 'node_modules', 'parse5'), path.join(modules, 'parse5'), 'dir');
  const registry = path.join(project.root, 'foliwake.plugins.json');
  const plugins = [{ package: '@foliwake/drupal' }];
  const extraToken = randomBytes(12).toString('hex');
  if (extraSources.length > 0) {
    await cp(path.join(REPO, 'test', 'sources', 'fixtures', 'community-plugin'), path.join(modules, '@fixture', 'foliwake-fixture-pages'), { recursive: true });
    plugins.push({ package: '@fixture/foliwake-fixture-pages' });
    s.writeExtra = async (id, items, revision, images = {}) => {
      const dir = path.join(project.root, id);
      await mkdir(dir, { recursive: true });
      for (const [name, file] of Object.entries(images)) await cp(file, path.join(dir, name));
      await writeFile(path.join(dir, 'pages.json'), JSON.stringify({ revision, token: extraToken, items }, null, 2));
    };
    for (const extra of extraSources) await s.writeExtra(extra.id, [], 'r0');
  }
  await writeFile(registry, JSON.stringify({ version: 1, plugins }));
  const raw = JSON.parse(await readFile(project.file, 'utf8'));
  raw.cache = { url: s.purgeProxy.origin };
  raw.sites = raw.sites.map(({ sources: _content, ...site }) => ({
    ...site,
    cache: { purgeTokenEnv: 'DE_PURGE_TOKEN' },
    sources: [
      { id: 'umami', plugin: 'drupal', owns: ['/articles', '/es'], settings: { baseUrl: s.sourceProxy.origin, languages: [{ langcode: 'en' }, { langcode: 'es', listTitle: 'Artículos' }] }, operator: { allowPrivateHosts: ['127.0.0.1'] } },
      ...extraSources.map((e) => ({ id: e.id, plugin: 'fixture-pages', owns: e.owns, settings: { file: `./${e.id}/pages.json` }, credentials: { token: 'DE_EXTRA_TOKEN' } })),
    ],
  }));
  await writeFile(project.file, JSON.stringify(raw, null, 2));
  s.projectFile = project.file;

  // The environment of this process's engine reads and of the child (no settle-delay override:
  // the publisher's real 15 s delayed final purge is kept).
  s.env = { ...process.env, ...extraEnv, FOLIWAKE_PLUGINS: registry, DE_SVC: secrets.FOLIWAKE_SERVICE_TOKEN, DE_FRESH: secrets.FOLIWAKE_FRESHNESS_TOKEN, DE_REV_USER: s.reviewUser, DE_REV_PASS: s.reviewPassword, DE_PURGE_TOKEN: purgeToken, DE_EXTRA_TOKEN: extraToken };
  delete s.env.FOLIWAKE_SETTLE_DELAY_MS;
  process.env.FOLIWAKE_PLUGINS = registry;
  process.env.DE_PURGE_TOKEN = purgeToken;
  process.env.DE_EXTRA_TOKEN = extraToken;
  delete process.env.FOLIWAKE_SETTLE_DELAY_MS;

  const { loadProjectConfig } = await import(`${REPO}/dist/sites/config.js`);
  const loaded = await loadProjectConfig({ file: project.file, env: s.env });
  s.site = loaded.sites.get('a');
  if (!s.site.store.bucket.startsWith('foliwake-test-')) throw new Error('refusing: not a foliwake-test-* bucket');
  s.settleDelayMs = s.site.settleDelayMs;
  const { createS3Store } = await import(`${REPO}/dist/store/index.js`);
  s.store = createS3Store(s.site.store);

  // Live origin (this process) + Varnish in front of it; purges go through the purge proxy.
  const { startSitesOrigin } = await import('@foliwake/origin/server');
  s.origin = await startSitesOrigin({ channel: 'live', port: 0, sites: [{ id: 'a', store: s.store, liveHosts: [LIVE_HOST], previewBaseHost: 'preview.a.localhost' }], log() {} });
  s.cleanups.push(() => new Promise((resolve) => s.origin.close(() => resolve())));
  s.varnish = await startVarnish({ backendPort: s.origin.address().port, purgeToken, log });
  s.purgeProxy.targetPort = s.varnish.port;
  s.live = (pathname) => viaVarnish(s.varnish.port, pathname);

  s.integration = {
    version: 1,
    server: { host: '127.0.0.1', port: ENGINE_PORT, reviewBaseUrl: `http://127.0.0.1:${ENGINE_PROXY_PORT}` },
    connections: [{
      id: 'umami', site: 'a', sourceId: 'umami', languages: ['en', 'es'], serviceTokenEnv: 'DE_SVC',
      freshness: { baseUrl: s.freshProxy.origin, tokenEnv: 'DE_FRESH', allowPrivateHosts: ['127.0.0.1'], timeoutMs: 10000 },
      review: { basicUserEnv: 'DE_REV_USER', basicPasswordEnv: 'DE_REV_PASS' },
      drupalOrigin: DRUPAL,
    }],
  };

  // ---------------------------------------------------------------- engine child
  s.engineLog = path.join(scratch, 'engine.log');
  const engineOut = createWriteStream(s.engineLog, { flags: 'a' });
  s.startEngine = async ({ crash = null } = {}) => {
    const spec = path.join(scratch, `engine-spec-${Date.now()}.json`);
    await writeFile(spec, JSON.stringify({ projectFile: s.projectFile, integration: s.integration, port: ENGINE_PORT, crash }), { mode: 0o600 });
    const child = spawn(process.execPath, [path.join(HERE, 'engine-child.mjs'), spec], { env: s.env, stdio: ['ignore', 'pipe', 'pipe'] });
    s.engine = child;
    const ready = new Promise((resolve, reject) => {
      let buf = '';
      const onData = (chunk) => {
        engineOut.write(chunk);
        buf += chunk.toString('utf8');
        if (/READY http/.test(buf)) resolve();
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', (c) => engineOut.write(c));
      child.once('exit', (code, signal) => reject(new Error(`engine exited early (${code ?? signal}); see ${s.engineLog}`)));
    });
    child.exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    await Promise.race([ready, sleep(30000).then(() => { throw new Error('engine did not start in 30 s'); })]);
    log(`engine pid ${child.pid}${crash ? ` (crash=${crash})` : ''}`);
    return child;
  };
  s.stopEngine = async () => {
    if (!s.engine || s.engine.exitCode !== null || s.engine.signalCode !== null) return;
    s.engine.kill('SIGTERM');
    await Promise.race([s.engine.exited, sleep(10000)]);
    if (s.engine.exitCode === null && s.engine.signalCode === null) s.engine.kill('SIGKILL');
  };
  s.cleanups.push(() => s.stopEngine());

  // ---------------------------------------------------------------- engine API (as the Drupal backend would; for evidence reads)
  s.api = async (method, route, body) => {
    const res = await fetch(`http://127.0.0.1:${ENGINE_PORT}/integration/v1/connections/umami${route}`, {
      method,
      headers: { authorization: `Bearer ${s.serviceToken}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  s.command = async (id) => (await s.api('GET', `/commands/${id}`)).json;
  s.review = async (id) => (await s.api('GET', `/reviews/${id}`)).json;
  s.reviewFetch = (pathname) => fetch(`http://127.0.0.1:${ENGINE_PORT}${pathname}`, { headers: { authorization: `Basic ${Buffer.from(`${s.reviewUser}:${s.reviewPassword}`).toString('base64')}` } });

  // Engine databases, read-only (evidence: commands per key, publisher operations).
  s.integrationDb = () => new DatabaseSync(path.join(s.site.stateDir, 'integration.db'));
  s.publisherDb = () => new DatabaseSync(s.site.dbPath);
  s.engineCommands = (where = '1=1', ...params) => {
    const db = s.integrationDb();
    try {
      return db.prepare(`SELECT * FROM commands WHERE ${where} ORDER BY created_at, rowid`).all(...params);
    } finally {
      db.close();
    }
  };
  s.liveRef = async () => {
    const ref = await s.store.get('refs/live.json');
    return ref.status === 'ok' ? JSON.parse(ref.body.toString('utf8')) : null;
  };
  /** Live content release entries: { path → entry }. */
  s.liveEntries = async () => {
    const ref = await s.liveRef();
    if (!ref) return {};
    const sr = JSON.parse((await s.store.get(`site-releases/${ref.site_release}.json`)).body.toString('utf8'));
    return JSON.parse((await s.store.get(`content-releases/${sr.content_release}.json`)).body.toString('utf8')).entries;
  };

  s.close = async () => {
    for (const fn of s.cleanups.reverse()) await fn().catch((error) => log(`cleanup: ${error.message}`));
    engineOut.end();
  };
  s.removeVarnish = () => s.varnish.remove();
  s.removeBucket = async () => {
    const { deleteTestBucket } = await import(`${REPO}/test/store/helpers.js`);
    if (!s.site.store.bucket.startsWith('foliwake-test-de-')) throw new Error('refusing to delete a bucket this demo did not create');
    await deleteTestBucket(s.site.store);
  };
  s.removeProject = () => rm(s.projectRoot, { recursive: true, force: true });
  return s;
}

/** Baseline (contract §9 step 1): init, full sync, preview and publish of every page, through the engine paths. */
export async function baseline(s) {
  const { runCommand } = await import(`${REPO}/dist/cli/commands.js`);
  const { runContentOperation } = await import(`${REPO}/dist/operations/content-operation.js`);
  const { createSiteEngine } = await import(`${REPO}/dist/integration/engine.js`);
  const quiet = console.log;
  console.log = () => {};
  let code;
  try {
    code = await runCommand({ name: 'init', args: [], options: { config: s.projectFile, site: 'a', json: true } });
  } finally {
    console.log = quiet;
  }
  if (code !== 0) throw new Error(`init failed (${code})`);
  const engine = await createSiteEngine(s.site);
  const synced = await engine.sync('umami');
  if (!synced.accepted) throw new Error(`baseline sync not accepted: ${synced.code} ${synced.message}`);
  const selected = await engine.selected('umami');
  const pages = [...new Set(selected.items.map((i) => i.page_id))];
  const preview = await runContentOperation(s.site, { kind: 'preview', pages, requestedBy: 'demo-baseline' });
  if (!['committed', 'done'].includes(preview.result.state)) throw new Error(`baseline preview: ${preview.result.state} ${preview.result.code} ${preview.result.message}`);
  const publish = await runContentOperation(s.site, { kind: 'publish', pages, requestedBy: 'demo-baseline', wait: true });
  if (!['committed', 'done'].includes(publish.result.state)) throw new Error(`baseline publish: ${publish.result.state} ${publish.result.code} ${publish.result.message}`);
  return { snapshot: selected.snapshot, pages: selected.items, preview: preview.result.siteRelease, live: publish.result.siteRelease, refresh: publish.refresh };
}
