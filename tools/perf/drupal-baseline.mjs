#!/usr/bin/env node
// Drupal → Foliwake phase-timing baseline on an ISOLATED local site.
//
//   node tools/perf/drupal-baseline.mjs --capture <dir> --work <dir> [--reps 3]
//        [--cache] [--stand http://127.0.0.1:8888] [--settle-ms 15000]
//
// - Source: the repository's Drupal JSON:API emulator
//   (test/plugins/drupal/fake-drupal.js) served on 127.0.0.1:18800 and seeded
//   from a read-only capture of the demo stand (tools/perf/capture-umami.mjs):
//   8 en + 8 es articles with their lead images, plus the connector's two
//   generated list pages (18 pages). Edits are made in the emulator only.
// - Store: a fresh foliwake-test-timing-<hex> bucket on the local SeaweedFS
//   (127.0.0.1:8333); state, plugin install, ledger and reports under --work.
// - Every step is the real CLI (a subprocess) with FOLIWAKE_TIMINGS_FILE: the
//   engine's own phase report plus the subprocess wall time and the 1-minute
//   load average before and after.
// - --cache: a private Varnish container foliwake-test-timing-varnish on
//   127.0.0.1:18801 (removed at the end) for the publish-with-cache scenario
//   (publish --wait: immediate purge, settle delay, delayed final purge).
// - --stand <url>: additionally an unchanged sync of a second site against
//   the real stand (anonymous, read-only GET requests).
//
// Scenarios (acquisition and publication are separate steps):
//   unchanged      sync (nothing changed upstream)
//   title          edit one en title → sync → preview the changed pages
//   image          replace one en lead image → sync → preview the changed pages
//   publish        edit → sync → preview ONE page → publish that page --expect (no cache)
//   publish-cache  the same with the cache configured and --wait (needs --cache)
//
// Writes <work>/results.json; summarize with tools/perf/summarize.mjs.
// Never logs credentials or content: reports hold phase names and numbers only.
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

import { renderSitesVcl } from '../../dist/cdn/varnish.js';
import { FakeDrupal } from '../../test/plugins/drupal/fake-drupal.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(REPO, 'src', 'cli', 'foliwake.js');
const DRUPAL_PORT = 18800;
const VARNISH_PORT = 18801;
const ORIGIN_PORT = 18802; // the Varnish backend (no origin is started: purges do not need one)
const VARNISH_NAME = 'foliwake-test-timing-varnish';
const SITE = 'perf';
const STAND_SITE = 'stand';

const { values } = parseArgs({
  options: {
    capture: { type: 'string' },
    work: { type: 'string' },
    reps: { type: 'string', default: '3' },
    cache: { type: 'boolean', default: false },
    stand: { type: 'string' },
    'settle-ms': { type: 'string', default: '15000' },
    endpoint: { type: 'string', default: 'http://127.0.0.1:8333' },
  },
});
if (!values.capture || !values.work) {
  console.error('usage: drupal-baseline.mjs --capture <dir> --work <dir> [--reps 3] [--cache] [--stand <url>] [--settle-ms 15000]');
  process.exit(2);
}
const REPS = Number(values.reps);
const WORK = path.resolve(values.work);
const run = promisify(execFile);
const log = (line) => console.log(`[perf ${new Date().toISOString().slice(11, 19)}] ${line}`);

// ---------------------------------------------------------------- emulator seeded from the capture

async function seededDrupal(base) {
  const capture = JSON.parse(await readFile(path.join(values.capture, 'capture.json'), 'utf8'));
  // The connector's default Drupal prefixes (/en/jsonapi, /es/jsonapi), as the stand answers them.
  const drupal = new FakeDrupal({ base, languages: capture.languages.map((langcode) => ({ langcode, prefix: langcode })) });
  const fileIds = new Map();
  for (const f of capture.files) fileIds.set(f.id, drupal.addFile({ filename: f.filename, mime: f.mime, bytes: await readFile(path.join(values.capture, f.file)) }));
  const mediaIds = new Map();
  for (const m of capture.media) {
    const translations = {};
    for (const [lang, t] of Object.entries(m.translations)) translations[lang] = { file: fileIds.get(t.file), alt: t.alt, name: t.name };
    mediaIds.set(m.id, drupal.addMedia(translations));
  }
  const articles = [];
  for (const a of capture.articles) {
    const id = drupal.addArticle({ media: a.media ? mediaIds.get(a.media) : null, created: Math.floor(Date.parse(a.created) / 1000), translations: a.translations });
    articles.push({ id, title: a.translations[capture.languages[0]].title });
  }
  return { drupal, articles, fileIds: [...fileIds.values()] };
}

function serve(drupal, port) {
  const server = http.createServer(async (req, res) => {
    try {
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k] = v;
      const response = await drupal.fetch(`${drupal.base}${req.url}`, { method: req.method, headers });
      const body = Buffer.from(await response.arrayBuffer());
      const out = {};
      response.headers.forEach((value, key) => {
        out[key] = value;
      });
      res.writeHead(response.status, { ...out, 'content-length': String(body.length) });
      res.end(body);
    } catch {
      res.destroy();
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

// ---------------------------------------------------------------- isolated project

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });

async function setupProject(base, bucket) {
  const root = path.join(WORK, 'project');
  await rm(root, { recursive: true, force: true });
  const codeRoot = path.join(root, `${SITE}-frontend`);
  for (const sub of ['components', 'scripts', 'styles']) await cp(path.join(REPO, sub), path.join(codeRoot, sub), { recursive: true });
  git(codeRoot, 'init', '-q', '-b', 'main');
  git(codeRoot, 'add', '-A');
  git(codeRoot, '-c', 'user.name=perf', '-c', 'user.email=perf@localhost', 'commit', '-q', '-m', 'perf code');
  // The connector package, installed as a deployment would (engine linked to this checkout).
  const modules = path.join(WORK, 'plugins', 'node_modules');
  await rm(path.join(WORK, 'plugins'), { recursive: true, force: true });
  await cp(path.join(REPO, 'plugins', 'drupal'), path.join(modules, '@foliwake', 'drupal'), { recursive: true });
  await symlink(REPO, path.join(modules, 'foliwake'), 'dir');
  const { dependencies = {} } = JSON.parse(await readFile(path.join(REPO, 'plugins', 'drupal', 'package.json'), 'utf8'));
  for (const name of Object.keys(dependencies)) {
    await mkdir(path.dirname(path.join(modules, ...name.split('/'))), { recursive: true });
    await symlink(path.join(REPO, 'node_modules', ...name.split('/')), path.join(modules, ...name.split('/')), 'dir');
  }
  const registry = path.join(WORK, 'plugins', 'foliwake.plugins.json');
  await writeFile(registry, JSON.stringify({ version: 1, plugins: [{ package: '@foliwake/drupal' }] }, null, 2));

  const site = (id, baseUrl, siteBucket, extra = {}) => ({
    id,
    code: { root: `./${SITE}-frontend`, repository: null, defaultBranch: 'main' },
    sources: [
      {
        id: 'umami',
        plugin: 'drupal',
        owns: ['/articles', '/es'],
        settings: { baseUrl, languages: [{ langcode: 'en' }, { langcode: 'es', listTitle: 'Artículos' }] },
        operator: { allowPrivateHosts: ['127.0.0.1'] },
      },
    ],
    storage: { endpoint: values.endpoint, bucket: siteBucket },
    stateDir: `./state/${id}`,
    liveHosts: [`${id}.localhost`],
    previewBaseHost: `preview.${id}.localhost`,
    ...extra,
  });
  const sites = [site(SITE, base, bucket)];
  // The real stand: sync only (reads the store: a never-created bucket means no published pages).
  if (values.stand) sites.push(site(STAND_SITE, values.stand.replace(/\/+$/, ''), `foliwake-test-timing-never-${randomBytes(4).toString('hex')}`));
  const plain = path.join(root, 'foliwake.config.json');
  await writeFile(plain, JSON.stringify({ version: 1, sites }, null, 2));
  // The same sites with a cache: Varnish on VARNISH_PORT, purge token from PERF_PURGE_TOKEN (never written to a file).
  const cached = path.join(root, 'foliwake.cache.config.json');
  await writeFile(cached, JSON.stringify({ version: 1, cache: { url: `http://127.0.0.1:${VARNISH_PORT}` }, sites: sites.map((s) => (s.id === SITE ? { ...s, cache: { purgeTokenEnv: 'PERF_PURGE_TOKEN' } } : s)) }, null, 2));
  return { root, plain, cached, registry };
}

// ---------------------------------------------------------------- CLI steps

const runs = [];
let project;
let purgeToken = null;

async function step(scenario, rep, name, args, { config = project.plain, site = SITE } = {}) {
  const reportFile = path.join(WORK, 'reports', `${scenario}-${rep}-${name}.json`);
  const env = {
    ...process.env,
    FOLIWAKE_PLUGINS: project.registry,
    FOLIWAKE_HOST_LEDGER_DIR: path.join(WORK, 'ledger'),
    FOLIWAKE_SETTLE_DELAY_MS: values['settle-ms'],
    FOLIWAKE_TIMINGS_FILE: reportFile,
    NODE_NO_WARNINGS: '1',
    ...(purgeToken ? { PERF_PURGE_TOKEN: purgeToken } : {}),
  };
  delete env.FOLIWAKE_TIMINGS;
  const loadBefore = os.loadavg()[0];
  const start = performance.now();
  let stdout = '';
  let stderr = '';
  let exit = 0;
  try {
    ({ stdout, stderr } = await run(process.execPath, [CLI, ...args, '--config', config, '--site', site, '--json'], { cwd: project.root, env, maxBuffer: 64 << 20 }));
  } catch (error) {
    exit = error.code ?? 1;
    stdout = error.stdout ?? '';
    stderr = error.stderr ?? '';
  }
  const wallMs = performance.now() - start;
  const loadAfter = os.loadavg()[0];
  let json = null;
  try {
    json = JSON.parse(stdout);
  } catch {
    // not JSON
  }
  let report = null;
  try {
    report = JSON.parse(await readFile(reportFile, 'utf8'));
  } catch {
    // no report (the command failed before it started)
  }
  const record = { scenario, rep, step: name, command: args[0], pages: args.filter((a) => /^[a-z0-9-]+-[0-9a-f]{12}$/.test(a)).length, exit, wallMs: Math.round(wallMs), loadBefore, loadAfter, report };
  runs.push(record);
  log(`${scenario} #${rep} ${name}: exit ${exit}, ${Math.round(wallMs)} ms wall, engine ${report?.totalMs ?? '?'} ms, load ${loadBefore.toFixed(1)}→${loadAfter.toFixed(1)}`);
  if (exit !== 0) throw new Error(`${scenario} ${name} failed (exit ${exit}): ${stderr.slice(0, 2000)}${stdout.slice(0, 2000)}`);
  return json;
}

let lastDigests = new Map();
const pageIds = new Map(); // document → page_id
function changedPages(syncJson) {
  const result = syncJson.results[0];
  const changed = [];
  for (const item of result.items) {
    pageIds.set(item.document, item.page_id);
    if (lastDigests.get(item.document) !== item.digest) changed.push(item.page_id);
  }
  lastDigests = new Map(result.items.map((i) => [i.document, i.digest]));
  return changed.sort();
}

async function refs(channel) {
  const { createS3Store } = await import('../../dist/store/index.js');
  const { loadProjectConfig } = await import('../../dist/sites/config.js');
  const loaded = await loadProjectConfig({ file: project.plain, env: process.env });
  const store = createS3Store(loaded.sites.get(SITE).store);
  const got = await store.get(`refs/${channel}.json`);
  return got.status === 'ok' ? JSON.parse(Buffer.from(got.body).toString('utf8')) : null;
}

// ---------------------------------------------------------------- main

const bucket = `foliwake-test-timing-${randomBytes(4).toString('hex')}`;
await mkdir(path.join(WORK, 'reports'), { recursive: true });
const { drupal, articles, fileIds } = await seededDrupal(`http://127.0.0.1:${DRUPAL_PORT}`);
const server = await serve(drupal, DRUPAL_PORT);
let varnishStarted = false;
const environment = {
  date: new Date().toISOString(),
  node: process.version,
  os: `${os.type()} ${os.release()} ${os.arch()}`,
  cpu: `${os.cpus()[0]?.model} × ${os.cpus().length}`,
  memoryGiB: Math.round(os.totalmem() / 2 ** 30),
  loadAtStart: os.loadavg(),
  bucket,
  work: WORK,
  reps: REPS,
  settleDelayMs: Number(values['settle-ms']),
  source: `FakeDrupal (test/plugins/drupal/fake-drupal.js) on 127.0.0.1:${DRUPAL_PORT}, seeded from the read-only Umami capture`,
  articles: articles.length,
  files: fileIds.length,
};
try {
  project = await setupProject(`http://127.0.0.1:${DRUPAL_PORT}`, bucket);
  log(`isolated site "${SITE}": bucket ${bucket}, work ${WORK}`);

  // ---- setup (recorded, not part of the baseline tables)
  await step('setup', 1, 'init', ['init']);
  const first = await step('setup', 1, 'sync', ['sync']);
  const all = changedPages(first);
  await step('setup', 1, 'preview-all', ['preview']);
  const previewAll = (await refs('preview')).site_release;
  await step('setup', 1, 'publish-all', ['publish', ...all, '--expect', previewAll]);

  // ---- acquisition: unchanged sync
  for (let rep = 1; rep <= REPS; rep++) {
    const json = await step('unchanged', rep, 'sync', ['sync']);
    const changed = changedPages(json);
    if (json.results[0].status !== 'unchanged' || changed.length) throw new Error(`unchanged sync changed ${changed.length} page(s): ${json.results[0].status}`);
  }

  // ---- title-only edit: sync + preview of the changed pages
  for (let rep = 1; rep <= REPS; rep++) {
    const article = articles[rep - 1];
    drupal.editArticle(article.id, 'en', { title: `${article.title} (perf title ${rep})` });
    const json = await step('title', rep, 'sync', ['sync']);
    const changed = changedPages(json);
    runs.at(-1).changed = changed.length;
    await step('title', rep, 'preview-changed', ['preview', ...changed]);
  }

  // ---- image-only edit: replace one en lead image's bytes (another captured picture)
  for (let rep = 1; rep <= REPS; rep++) {
    const article = drupal.nodes.get(articles[rep + 2].id);
    const media = drupal.media.get(article.media);
    const fileId = media.translations.en.file;
    const donor = drupal.files.get(fileIds[(fileIds.indexOf(fileId) + 2 * rep + 1) % fileIds.length]);
    drupal.editFile(fileId, { bytes: donor.bytes });
    const json = await step('image', rep, 'sync', ['sync']);
    const changed = changedPages(json);
    runs.at(-1).changed = changed.length;
    await step('image', rep, 'preview-changed', ['preview', ...changed]);
  }

  // ---- publication of ONE already-previewed page (no cache, then with cache)
  const publishScenario = async (scenario, config, extra) => {
    for (let rep = 1; rep <= REPS; rep++) {
      const article = articles[4 + ((rep - 1) % 4)];
      drupal.editArticle(article.id, 'en', { title: `${article.title} (${scenario} ${rep})` });
      const json = await step(scenario, rep, 'sync', ['sync'], { config });
      changedPages(json);
      const nid = drupal.nodes.get(article.id).nid;
      const pageId = pageIds.get(`en/node-${nid}.md`);
      await step(scenario, rep, 'preview-one', ['preview', pageId], { config });
      const expect = (await refs('preview')).site_release;
      await step(scenario, rep, 'publish-one', ['publish', pageId, '--expect', expect, ...extra], { config });
    }
  };
  await publishScenario('publish', project.plain, []);

  if (values.cache) {
    purgeToken = randomBytes(24).toString('hex');
    const vclDir = path.join(WORK, 'varnish');
    await mkdir(vclDir, { recursive: true });
    await writeFile(path.join(vclDir, 'default.vcl'), await renderSitesVcl({ backendPort: ORIGIN_PORT, sites: [{ id: SITE, hosts: [`${SITE}.localhost`], purgeToken }] }));
    await run('docker', ['rm', '-f', VARNISH_NAME]).catch(() => {});
    await run('docker', ['run', '-d', '--name', VARNISH_NAME, '-p', `127.0.0.1:${VARNISH_PORT}:80`, '-v', `${vclDir}/default.vcl:/etc/varnish/default.vcl:ro`, 'varnish:9.0.4']);
    varnishStarted = true;
    for (let i = 0; i < 80; i++) {
      if (await fetch(`http://127.0.0.1:${VARNISH_PORT}/__cache-probe`).then(() => true, () => false)) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await rm(path.join(vclDir, 'default.vcl'), { force: true }); // holds the token; the container keeps its copy until removed
    await publishScenario('publish-cache', project.cached, ['--wait']);
  }

  // ---- optional: unchanged sync against the real stand (anonymous, read-only)
  if (values.stand) {
    await step('stand', 0, 'sync-first', ['sync'], { site: STAND_SITE });
    for (let rep = 1; rep <= REPS; rep++) await step('stand', rep, 'sync', ['sync'], { site: STAND_SITE });
  }
} finally {
  environment.loadAtEnd = os.loadavg();
  await writeFile(path.join(WORK, 'results.json'), `${JSON.stringify({ environment, runs }, null, 2)}\n`);
  server.close();
  if (varnishStarted) await run('docker', ['rm', '-f', VARNISH_NAME]).catch(() => {});
  log(`results: ${path.join(WORK, 'results.json')} (${runs.length} steps); bucket ${bucket} and ${WORK} are kept for reproduction`);
}
