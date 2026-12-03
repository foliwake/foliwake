#!/usr/bin/env node
// Preview-preserve measurement: the selected-page
// Update and the publication of one article on an ISOLATED local site shaped like
// a hosted demo site — three sources:
//   umami   the Drupal connector against the repository's JSON:API emulator
//           (test/plugins/drupal/fake-drupal.js) seeded from the read-only demo
//           capture (tools/perf/capture-umami.mjs): 16 articles + 2 lists = 18 pages;
//   gdocs   Google-Docs-like fixture source (test/sources/fixtures/community-plugin):
//           /company/about (live, with an unpublished edit) and /company/approach (unpublished);
//   github  Git-Markdown-like fixture source: 6 lessons, /lessons/grow-lamps unpublished.
//
//   node tools/perf/preview-preserve.mjs --capture <dir> --work <dir> [--label before] [--rtt-ms 0]
//        [--title-reps 6] [--reps 3]
//
// Storage: a fresh foliwake-test-pp-<hex> bucket on the local SeaweedFS, reached through
// tools/perf/latency-proxy.mjs (in this process), which counts every request (GET, HEAD,
// PUT, COPY, …, bytes, repeated accesses to the same key) and, with --rtt-ms N, delays each
// request by one simulated round trip: SIMULATED latency, not a hosted measurement.
// Steps run in their own processes: `sync --source umami` (the CLI; the integration's full
// sync) and tools/perf/run-content-operation.mjs for the Update preview (runContentOperation
// with every umami page, as the integration engine calls it) and the publication of one
// article (`--expect` the preview, no cache configured: content commit only).
// Scenarios: S1 no source change; S2 one en title change (cold first run + warm runs, each
// followed by a publication of that article); S3 one lead image replaced; S4 one alias
// change; S5 a title change while another Drupal article has an unpublished previewed edit.
// The Docs/Git fixture pages (two unpublished pages, one unpublished edit) exist throughout.
// After each Update the script records whether every unrelated preview page kept the same
// body/media. Writes <work>/results.json; never logs credentials or content.
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

import { FakeDrupal } from '../../test/plugins/drupal/fake-drupal.js';
import { startLatencyProxy, summarizeLog } from './latency-proxy.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(REPO, 'src', 'cli', 'foliwake.js');
const SITE = 'pp';
const { values } = parseArgs({
  options: {
    capture: { type: 'string' },
    work: { type: 'string' },
    reps: { type: 'string', default: '3' },
    'title-reps': { type: 'string', default: '6' },
    'rtt-ms': { type: 'string', default: '0' },
    label: { type: 'string', default: 'run' },
    port: { type: 'string', default: '18810' },
    endpoint: { type: 'string', default: 'http://127.0.0.1:8333' },
  },
});
if (!values.capture || !values.work) {
  console.error('usage: preview-preserve.mjs --capture <dir> --work <dir> [--reps 3] [--label before|after]');
  process.exit(2);
}
const REPS = Number(values.reps);
const TITLE_REPS = Number(values['title-reps']);
const RTT = Number(values['rtt-ms']);
const RUNNER = path.join(REPO, 'tools', 'perf', 'run-content-operation.mjs');
const WORK = path.resolve(values.work);
const PORT = Number(values.port);
const run = promisify(execFile);
const log = (line) => console.log(`[pp ${new Date().toISOString().slice(11, 19)}] ${line}`);
const EXTRA_TOKEN = randomBytes(12).toString('hex'); // fixture source token (env only, never written to results)

async function seededDrupal(base) {
  const capture = JSON.parse(await readFile(path.join(values.capture, 'capture.json'), 'utf8'));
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
  const jpgs = capture.files.filter((f) => /\.jpe?g$/i.test(f.filename)).map((f) => path.join(values.capture, f.file));
  return { drupal, articles, jpgs };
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

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });

async function writePages(dir, revision, items, images) {
  await mkdir(dir, { recursive: true });
  for (const [name, file] of Object.entries(images)) await cp(file, path.join(dir, name));
  await writeFile(path.join(dir, 'pages.json'), JSON.stringify({ revision, token: EXTRA_TOKEN, items }, null, 2));
}

const gdocsItems = (aboutBody) => [
  { nativeId: 'doc:about', path: '/company/about', title: 'About us', body: aboutBody, image: { name: 'about.jpg', file: 'a.jpg', alt: 'About' } },
  { nativeId: 'doc:approach', path: '/company/approach', title: 'Our approach', body: 'How we cook. Never published.', image: { name: 'approach.jpg', file: 'b.jpg', alt: 'Approach' } },
];
const githubItems = ['basics', 'compost', 'seeds', 'pruning', 'night', 'grow-lamps'].map((slug, i) => ({
  nativeId: `lesson:${slug}`,
  path: `/lessons/${slug}`,
  title: `Lesson ${slug}`,
  body: `Lesson ${i + 1} text.${slug === 'grow-lamps' ? ' Unpublished lesson.' : ''}`,
  ...(i % 2 === 0 ? { image: { name: `${slug}.jpg`, file: i % 4 === 0 ? 'a.jpg' : 'b.jpg', alt: slug } } : {}),
}));

async function setupProject(base, bucket, jpgs, endpoint) {
  const root = path.join(WORK, 'project');
  await rm(root, { recursive: true, force: true });
  const codeRoot = path.join(root, `${SITE}-frontend`);
  for (const sub of ['components', 'scripts', 'styles']) await cp(path.join(REPO, sub), path.join(codeRoot, sub), { recursive: true });
  git(codeRoot, 'init', '-q', '-b', 'main');
  git(codeRoot, 'add', '-A');
  git(codeRoot, '-c', 'user.name=perf', '-c', 'user.email=perf@localhost', 'commit', '-q', '-m', 'perf code');
  const modules = path.join(WORK, 'plugins', 'node_modules');
  await rm(path.join(WORK, 'plugins'), { recursive: true, force: true });
  await cp(path.join(REPO, 'plugins', 'drupal'), path.join(modules, '@foliwake', 'drupal'), { recursive: true });
  await cp(path.join(REPO, 'test', 'sources', 'fixtures', 'community-plugin'), path.join(modules, '@fixture', 'foliwake-fixture-pages'), { recursive: true });
  await symlink(REPO, path.join(modules, 'foliwake'), 'dir');
  const { dependencies = {} } = JSON.parse(await readFile(path.join(REPO, 'plugins', 'drupal', 'package.json'), 'utf8'));
  for (const name of Object.keys(dependencies)) {
    await mkdir(path.dirname(path.join(modules, ...name.split('/'))), { recursive: true });
    await symlink(path.join(REPO, 'node_modules', ...name.split('/')), path.join(modules, ...name.split('/')), 'dir');
  }
  const registry = path.join(WORK, 'plugins', 'foliwake.plugins.json');
  await writeFile(registry, JSON.stringify({ version: 1, plugins: [{ package: '@foliwake/drupal' }, { package: '@fixture/foliwake-fixture-pages' }] }, null, 2));
  const images = { 'a.jpg': jpgs[0], 'b.jpg': jpgs[1 % jpgs.length] };
  await writePages(path.join(root, 'gdocs'), 'g1', gdocsItems('About v1.'), images);
  await writePages(path.join(root, 'github'), 'c1', githubItems, images);
  const config = {
    version: 1,
    sites: [
      {
        id: SITE,
        code: { root: `./${SITE}-frontend`, repository: null, defaultBranch: 'main' },
        sources: [
          { id: 'umami', plugin: 'drupal', owns: ['/articles', '/es'], settings: { baseUrl: base, languages: [{ langcode: 'en' }, { langcode: 'es', listTitle: 'Artículos' }] }, operator: { allowPrivateHosts: ['127.0.0.1'] } },
          { id: 'gdocs', plugin: 'fixture-pages', owns: ['/company'], settings: { file: './gdocs/pages.json' }, credentials: { token: 'PP_EXTRA_TOKEN' } },
          { id: 'github', plugin: 'fixture-pages', owns: ['/lessons'], settings: { file: './github/pages.json' }, credentials: { token: 'PP_EXTRA_TOKEN' } },
        ],
        storage: { endpoint, bucket },
        stateDir: `./state/${SITE}`,
        liveHosts: [`${SITE}.localhost`],
        previewBaseHost: `preview.${SITE}.localhost`,
      },
    ],
  };
  const file = path.join(root, 'foliwake.config.json');
  await writeFile(file, JSON.stringify(config, null, 2));
  return { root, file, registry, images };
}

const runs = [];
let project;

let proxy;

// A runContentOperation step (Update preview / publication) in its own process.
async function operation(scenario, rep, name, kind, pages, expect = null) {
  const pagesFile = path.join(WORK, 'reports', `${scenario}-${rep}-${name}.pages.json`);
  await writeFile(pagesFile, JSON.stringify(pages));
  const out = path.join(WORK, 'reports', `${scenario}-${rep}-${name}.op.json`);
  const env = { ...process.env, FOLIWAKE_PLUGINS: project.registry, FOLIWAKE_HOST_LEDGER_DIR: path.join(WORK, 'ledger'), NODE_NO_WARNINGS: '1', PP_EXTRA_TOKEN: EXTRA_TOKEN };
  delete env.FOLIWAKE_TIMINGS;
  delete env.FOLIWAKE_TIMINGS_FILE;
  const mark = proxy.log.length;
  const loadBefore = os.loadavg()[0];
  const start = performance.now();
  let exit = 0;
  let stderr = '';
  try {
    await run(process.execPath, [RUNNER, '--config', project.file, '--site', SITE, '--kind', kind, '--pages', pagesFile, '--out', out, ...(expect ? ['--expect', expect] : [])], { cwd: project.root, env, maxBuffer: 64 << 20 });
  } catch (error) {
    exit = error.code ?? 1;
    stderr = error.stderr ?? '';
  }
  const wallMs = Math.round(performance.now() - start);
  const op = JSON.parse(await readFile(out, 'utf8').catch(() => 'null'));
  const record = { scenario, rep, step: name, command: kind, exit, wallMs, loadBefore, loadAfter: os.loadavg()[0], report: op?.report ?? null, prePublisherMs: op?.prePublisherMs ?? null, history: op?.history ?? [], events: op?.events ?? [], result: op?.result ?? null, storage: summarizeLog(proxy.log.slice(mark)) };
  runs.push(record);
  log(`${scenario} #${rep} ${name}: exit ${exit}, ${wallMs} ms wall, pre-publisher ${record.prePublisherMs} ms, ${record.storage.requests} store requests`);
  if (exit !== 0) throw new Error(`${scenario} ${name} failed (exit ${exit}): ${stderr.slice(0, 1500)}`);
  return op;
}

async function step(scenario, rep, name, args) {
  const reportFile = path.join(WORK, 'reports', `${scenario}-${rep}-${name}.json`);
  const mark = proxy.log.length;
  const env = { ...process.env, FOLIWAKE_PLUGINS: project.registry, FOLIWAKE_HOST_LEDGER_DIR: path.join(WORK, 'ledger'), FOLIWAKE_SETTLE_DELAY_MS: '20', FOLIWAKE_TIMINGS_FILE: reportFile, NODE_NO_WARNINGS: '1', PP_EXTRA_TOKEN: EXTRA_TOKEN };
  delete env.FOLIWAKE_TIMINGS;
  const loadBefore = os.loadavg()[0];
  const start = performance.now();
  let stdout = '';
  let stderr = '';
  let exit = 0;
  try {
    ({ stdout, stderr } = await run(process.execPath, [CLI, ...args, '--config', project.file, '--site', SITE, '--json'], { cwd: project.root, env, maxBuffer: 64 << 20 }));
  } catch (error) {
    exit = error.code ?? 1;
    stdout = error.stdout ?? '';
    stderr = error.stderr ?? '';
  }
  const wallMs = performance.now() - start;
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
    // no report
  }
  const record = { scenario, rep, step: name, command: args[0], exit, wallMs: Math.round(wallMs), loadBefore, loadAfter: os.loadavg()[0], report, storage: summarizeLog(proxy.log.slice(mark)) };
  runs.push(record);
  log(`${scenario} #${rep} ${name}: exit ${exit}, ${Math.round(wallMs)} ms wall, engine ${report?.totalMs ?? '?'} ms`);
  if (exit !== 0) throw new Error(`${scenario} ${name} failed (exit ${exit}): ${stderr.slice(0, 1500)}${stdout.slice(0, 1500)}`);
  return json;
}

let storeHandle = null;
async function store() {
  if (storeHandle) return storeHandle;
  const { createS3Store } = await import('../../dist/store/index.js');
  const { loadProjectConfig } = await import('../../dist/sites/config.js');
  const loaded = await loadProjectConfig({ file: project.file, env: { ...process.env, PP_EXTRA_TOKEN: EXTRA_TOKEN } });
  storeHandle = createS3Store(loaded.sites.get(SITE).store);
  return storeHandle;
}
async function channel(name) {
  const s = await store();
  const prefix = name === 'preview' ? 'preview/' : '';
  const got = await s.get(`refs/${name}.json`);
  if (got.status !== 'ok') return null;
  const ref = JSON.parse(got.body.toString('utf8'));
  const sr = JSON.parse((await s.get(`${prefix}site-releases/${ref.site_release}.json`)).body.toString('utf8'));
  const cr = JSON.parse((await s.get(`${prefix}content-releases/${sr.content_release}.json`)).body.toString('utf8'));
  return { ref, sr, entries: cr.entries };
}
const identity = (entries) => Object.fromEntries(Object.entries(entries).map(([p, e]) => [p, JSON.stringify({ page: e.page_id, body: e.body, media: e.media })]));

const bucket = `foliwake-test-pp-${randomBytes(4).toString('hex')}`;
await mkdir(path.join(WORK, 'reports'), { recursive: true });
const { drupal, articles, jpgs } = await seededDrupal(`http://127.0.0.1:${PORT}`);
const server = await serve(drupal, PORT);
const environment = {
  label: values.label,
  date: new Date().toISOString(),
  engine: execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD']).toString().trim(),
  node: process.version,
  os: `${os.type()} ${os.release()} ${os.arch()}`,
  cpu: `${os.cpus()[0]?.model} × ${os.cpus().length}`,
  loadAtStart: os.loadavg(),
  bucket,
  reps: REPS,
  store: `${values.endpoint} (local SeaweedFS) through tools/perf/latency-proxy.mjs`,
  simulatedRttMs: RTT,
  latency: RTT > 0 ? `SIMULATED: ${RTT} ms per request injected by the proxy` : 'none injected (local SeaweedFS through the counting proxy)',
  fixtures: 'FIXTURES: FakeDrupal seeded from the read-only Umami capture (16 articles + 2 lists = 18 pages), gdocs fixture source (2 pages), github fixture source (6 lessons)',
};
const checks = [];
try {
  proxy = await startLatencyProxy({ targetPort: Number(new URL(values.endpoint).port || 80), targetHost: new URL(values.endpoint).hostname, rttMs: RTT });
  project = await setupProject(`http://127.0.0.1:${PORT}`, bucket, jpgs, proxy.origin);
  log(`isolated site "${SITE}": bucket ${bucket}, engine ${environment.engine}, proxy ${proxy.origin} rtt ${RTT} ms`);
  await step('setup', 1, 'init', ['init']);
  const synced = await step('setup', 1, 'sync-all', ['sync']);
  const byPath = new Map();
  const umamiPages = [];
  const pageOfDocument = new Map();
  for (const result of synced.results) {
    for (const item of result.items) {
      byPath.set(item.path, item.page_id);
      if (result.source === 'umami') {
        umamiPages.push(item.page_id);
        pageOfDocument.set(item.document, item.page_id);
      }
    }
  }
  await step('setup', 1, 'preview-full', ['preview']);
  const unpublished = ['/company/approach', '/lessons/grow-lamps'];
  const toPublish = [...byPath].filter(([p]) => !unpublished.includes(p)).map(([, id]) => id);
  await step('setup', 1, 'publish-all', ['publish', ...toPublish, '--expect', (await channel('preview')).ref.site_release]);
  // An unpublished edit of the live About page, then a full preview: the preview now holds
  // two unpublished pages and one unpublished edit outside the Drupal source.
  await writePages(path.join(project.root, 'gdocs'), 'g2', gdocsItems('About v2, an unpublished edit.'), project.images);
  await step('setup', 1, 'sync-gdocs', ['sync', '--source', 'gdocs']);
  await step('setup', 1, 'preview-full-2', ['preview']);

  const pageOf = (article) => pageOfDocument.get(`en/node-${drupal.nodes.get(article.id).nid}.md`);
  // One Update (sync + preview of every umami page) with the correctness check; `watch`: extra paths that must stay identical.
  async function update(scenario, rep, watch = []) {
    const before = await channel('preview');
    const liveBefore = await channel('live');
    await step(scenario, rep, 'sync-umami', ['sync', '--source', 'umami']);
    await operation(scenario, rep, 'update-preview', 'preview', umamiPages);
    const after = await channel('preview');
    const was = identity(before.entries);
    const now = identity(after.entries);
    const outside = [...Object.keys(was).filter((p) => !p.startsWith('/articles') && !p.startsWith('/es')), ...watch];
    const check = { scenario, rep, previewBefore: before.ref.site_release, previewAfter: after.ref.site_release, liveBefore: liveBefore.ref.site_release, outsideDrupal: outside.length, kept: outside.filter((p) => now[p] === was[p]).length, missing: outside.filter((p) => now[p] === undefined), changedOutside: outside.filter((p) => now[p] !== undefined && now[p] !== was[p]) };
    checks.push(check);
    log(`check ${scenario} #${rep}: watched ${outside.length}, kept identical ${check.kept}, missing ${check.missing.join(' ') || '-'}`);
    return { after, check, liveBefore };
  }
  async function publishOne(scenario, rep, article, previewRelease, check, liveBefore) {
    await operation(scenario, rep, 'publish-one', 'publish', [pageOf(article)], previewRelease);
    const liveAfter = await channel('live');
    check.liveAfter = liveAfter.ref.site_release;
    check.liveChanged = Object.keys({ ...liveAfter.entries, ...liveBefore.entries }).filter((p) => JSON.stringify(liveAfter.entries[p]) !== JSON.stringify(liveBefore.entries[p]));
  }

  // S1: no source change.
  for (let rep = 1; rep <= REPS; rep++) await update('s1-unchanged', rep);
  // S2: one en title change (rep 1 = cold: the first title Update after setup), then publish it.
  for (let rep = 1; rep <= TITLE_REPS; rep++) {
    const article = articles[(rep - 1) % 8];
    drupal.editArticle(article.id, 'en', { title: `${article.title} (pp ${rep})` });
    const { after, check, liveBefore } = await update('s2-title', rep);
    await publishOne('s2-title', rep, article, after.ref.site_release, check, liveBefore);
  }
  // S3: one en lead image's bytes replaced by another captured picture.
  for (let rep = 1; rep <= REPS; rep++) {
    const node = drupal.nodes.get(articles[rep + 2].id);
    const fileId = drupal.media.get(node.media).translations.en.file;
    const donor = drupal.files.get([...drupal.files.keys()].filter((id) => id !== fileId)[rep % (drupal.files.size - 1)]);
    drupal.editFile(fileId, { bytes: donor.bytes });
    await update('s3-image', rep);
  }
  // S4: one en alias change (the page moves within /articles).
  for (let rep = 1; rep <= REPS; rep++) {
    const article = articles[rep + 4];
    drupal.editArticle(article.id, 'en', { alias: `/articles/pp-moved-${rep}-${randomBytes(2).toString('hex')}` });
    await update('s4-alias', rep);
  }
  // S5: another Drupal article has an unpublished, previewed edit; then title changes elsewhere.
  const edited = articles[7];
  drupal.editArticle(edited.id, 'en', { title: `${edited.title} (unpublished edit)` });
  await update('s5-setup', 1);
  const editedPath = Object.entries((await channel('preview')).entries).find(([, e]) => e.page_id === pageOf(edited))[0];
  for (let rep = 1; rep <= REPS; rep++) {
    const article = articles[rep - 1];
    drupal.editArticle(article.id, 'en', { title: `${article.title} (s5 ${rep})` });
    await update('s5-mixed', rep, [editedPath]);
  }
} finally {
  environment.loadAtEnd = os.loadavg();
  await writeFile(path.join(WORK, 'results.json'), `${JSON.stringify({ environment, checks, runs }, null, 2)}\n`);
  server.close();
  await proxy?.close();
  log(`results: ${path.join(WORK, 'results.json')}; bucket ${bucket} kept`);
}
