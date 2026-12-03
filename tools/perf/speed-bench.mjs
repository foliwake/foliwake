#!/usr/bin/env node
// Speed work package W0: a repeatable before/after benchmark of the two entry points that the hosted
// observations measured — the Drupal editor path (integration API: update-preview → confirm-review →
// publish-reviewed, executed by the integration worker) and the admin dashboard path (POST
// …/preview with a sync first, POST …/publish with the reviewed version, executed as admin jobs).
//
//   node tools/perf/speed-bench.mjs --path integration|admin --work <dir> [--label before]
//        [--rtt-ms 0] [--throttle] [--warm 5] [--reps 3] [--settle-ms 15000]
//
// FIXTURE (isolated, resembling the hosted demo): the Drupal-like connector of the Drupal editor
// tests (test/drupal-editor/harness.js) with 16 articles (each with its own lead image, generated
// deterministically here) + their list page, a Google-Docs-like source (About: live with an
// unpublished edit; Approach: never published) and a Git-Markdown-like source (6 lessons, Grow
// lamps never published). Storage: a fresh foliwake-test-* bucket on the local SeaweedFS reached
// through tools/perf/latency-proxy.mjs (in this process), which counts every physical request; with
// --rtt-ms N each request waits one SIMULATED round trip; with --throttle the proxy answers 429 to a
// PUT on a key that already has a PUT in flight (an EMULATION of R2's concurrent-write throttling).
// Cache: a fake Varnish BAN endpoint in this process (always 200); the real settle delay
// (--settle-ms, default the product default 15000 ms) is used, so "final ack" includes it.
//
// Everything runs in ONE long-lived process (as the hosted admin / integration servers do): the
// integration service and, for --path admin, the admin server are started in-process. "cold" is
// the first measured operation after setup, after resetting the process-level capability cache
// when the engine has one (src/store/capability-cache.ts, W1); the HTTP keep-alive pool, module and
// JIT caches are warm. Every operation writes its own timing report
// (FOLIWAKE_INTEGRATION_TIMINGS_DIR / FOLIWAKE_ADMIN_TIMINGS_DIR). Writes <work>/results.json; never
// logs credentials or content. The bucket is deleted at the end unless --keep.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { startLatencyProxy, summarizeLog } from './latency-proxy.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { values } = parseArgs({
  options: {
    path: { type: 'string' },
    work: { type: 'string' },
    label: { type: 'string', default: 'run' },
    'rtt-ms': { type: 'string', default: '0' },
    throttle: { type: 'boolean', default: false },
    warm: { type: 'string', default: '5' },
    reps: { type: 'string', default: '3' },
    'settle-ms': { type: 'string', default: '15000' },
    endpoint: { type: 'string', default: 'http://127.0.0.1:8333' },
    keep: { type: 'boolean', default: false },
    only: { type: 'string', default: '' },
  },
});
if (!['integration', 'admin'].includes(values.path) || !values.work) {
  console.error('usage: speed-bench.mjs --path integration|admin --work <dir> [--label x] [--rtt-ms 0] [--throttle] [--warm 5] [--reps 3] [--settle-ms 15000]');
  process.exit(2);
}
const PATH_KIND = values.path;
const WORK = path.resolve(values.work);
const RTT = Number(values['rtt-ms']);
const WARM = Number(values.warm);
const REPS = Number(values.reps);
const SETTLE = Number(values['settle-ms']);
const ONLY = new Set(values.only.split(',').filter(Boolean));
const want = (name) => ONLY.size === 0 || ONLY.has(name);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (line) => console.log(`[speed ${PATH_KIND} ${new Date().toISOString().slice(11, 19)}] ${line}`);
const REPORTS = path.join(WORK, 'reports');
await rm(WORK, { recursive: true, force: true });
await mkdir(REPORTS, { recursive: true });

// ---------------------------------------------------------------- environment, before importing the engine
process.env.FOLIWAKE_SETTLE_DELAY_MS = String(SETTLE);
process.env.FOLIWAKE_INTEGRATION_TIMINGS_DIR = REPORTS;
const PURGE_TOKEN = randomBytes(16).toString('hex');
process.env.BENCH_PURGE_TOKEN = PURGE_TOKEN;
delete process.env.FOLIWAKE_TIMINGS;
delete process.env.FOLIWAKE_TIMINGS_FILE;

const { createHarness, A, B } = await import('../../test/drupal-editor/harness.js');

// ---------------------------------------------------------------- fake Varnish (BAN → 200)
// A raw TCP server: Node's HTTP parser does not accept the BAN method.
const bans = { count: 0 };
const varnish = net.createServer((socket) => {
  let head = '';
  socket.on('data', (chunk) => {
    head += chunk.toString('latin1');
    if (!head.includes('\r\n\r\n')) return;
    const ok = /^BAN /.test(head) && head.toLowerCase().includes(`x-purge-token: ${PURGE_TOKEN}`);
    if (ok) bans.count += 1;
    socket.end(`HTTP/1.1 ${ok ? '200 OK' : '403 Forbidden'}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
  });
  socket.on('error', () => {});
});
await new Promise((r) => varnish.listen(0, '127.0.0.1', r));
const varnishUrl = `http://127.0.0.1:${varnish.address().port}`;

// ---------------------------------------------------------------- deterministic images
const { default: sharp } = await import('sharp');
async function makeImage(seed) {
  const width = 960;
  const height = 640;
  const raw = Buffer.alloc(width * height * 3);
  let x = seed * 2654435761 >>> 0;
  for (let i = 0; i < width * height; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    const px = i % width;
    const py = Math.floor(i / width);
    const noise = (x >>> 24) & 31;
    raw[i * 3] = (Math.sin((px + seed * 37) / 40) * 90 + 120 + noise) & 255;
    raw[i * 3 + 1] = (Math.cos((py + seed * 11) / 30) * 90 + 120 + noise) & 255;
    raw[i * 3 + 2] = ((px ^ py) + seed * 13 + noise) & 255;
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 80 }).toBuffer();
}

// ---------------------------------------------------------------- store proxy and harness
const target = new URL(values.endpoint);
const proxy = await startLatencyProxy({ targetPort: Number(target.port || 80), targetHost: target.hostname, rttMs: RTT, throttleConcurrentWrites: values.throttle });
const environment = {
  label: values.label,
  path: PATH_KIND,
  date: new Date().toISOString(),
  engine: execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD']).toString().trim(),
  engineDirty: execFileSync('git', ['-C', REPO, 'status', '--porcelain', '--untracked-files=no', '--', 'src']).toString().trim() !== '',
  node: process.version,
  os: `${os.type()} ${os.release()} ${os.arch()}`,
  cpu: `${os.cpus()[0]?.model} × ${os.cpus().length}`,
  loadAtStart: os.loadavg(),
  store: `${values.endpoint} (local SeaweedFS) through tools/perf/latency-proxy.mjs`,
  simulatedRttMs: RTT,
  latency: RTT > 0 ? `SIMULATED: ${RTT} ms per request injected by the proxy` : 'none injected (local SeaweedFS through the counting proxy)',
  throttle: values.throttle ? 'EMULATED: the proxy answers 429 to a PUT on a key with another PUT in flight' : 'none',
  settleDelayMs: SETTLE,
  cache: 'fake Varnish BAN endpoint in-process (always 200)',
  fixtures: 'FIXTURE: Drupal-like connector, 16 articles with distinct generated lead images + list page; Docs-like source (About live with an unpublished edit, Approach unpublished); Git-like source (6 lessons, Grow lamps unpublished)',
  warm: WARM,
  reps: REPS,
};
const h = await createHarness({ extraSources: [{ id: 'gdocs', owns: ['/company'] }, { id: 'github', owns: ['/lessons'] }], endpoint: proxy.origin, settleDelayMs: SETTLE, cache: { url: varnishUrl, tokenEnv: 'BENCH_PURGE_TOKEN' } });
environment.bucket = h.site.store.bucket;
log(`isolated site: bucket ${environment.bucket}, engine ${environment.engine}${environment.engineDirty ? '+dirty' : ''}, rtt ${RTT} ms${values.throttle ? ', fake 429' : ''}`);

const sha = async (bytes) => createHash('sha256').update(bytes).digest('hex');
const images = [];
for (let i = 0; i < 24; i++) images.push(await makeImage(i + 1));
const uuidOf = (n) => `dddddddd-0000-4000-8000-${String(n).padStart(12, '0')}`;
const fileOf = (n) => `f${String(n).padStart(7, '0')}-0000-4000-8000-0000000000ff`;
const body = (n, extra = '') => [`Article ${n} first paragraph about cooking. ${extra}`.trim(), '', ...Array.from({ length: 6 }, (_, i) => `Paragraph ${i + 2} of article ${n}: ${'lorem ipsum dolor sit amet '.repeat(8)}`)].join('\n');
async function setImage(n, imageIndex) {
  const name = `img-${n}.jpg`;
  await writeFile(path.join(h.upstreamDir, name), images[imageIndex]);
  return { file: fileOf(n), bytes: name, alt: `Picture ${n}`, sha256: await sha(images[imageIndex]) };
}
// A and B from the harness, plus 14 more (16 articles); every article gets its own lead image.
h.drupal.get(A.uuid).image = await setImage(1, 0);
h.drupal.get(B.uuid).image = await setImage(2, 1);
for (const [uuid, n] of [[A.uuid, 1], [B.uuid, 2]]) Object.assign(h.drupal.get(uuid), { body: body(n) });
const articles = [A.uuid, B.uuid];
for (let n = 3; n <= 16; n++) {
  const uuid = uuidOf(n);
  h.drupal.set(uuid, { uuid, nid: 10 + n, vid: 1, changed: 1000, format: 'basic_html', alias: `/articles/article-${n}`, title: `Article ${n} v1`, body: body(n), linkTo: null, image: await setImage(n, n - 1), draft: false, eligible: true });
  articles.push(uuid);
}
await h.writeConnector();
const gdocsItems = (about) => [
  { nativeId: 'doc:about', path: '/company/about', title: 'About us', body: about, image: { name: 'about.jpg', file: 'road.jpg', alt: 'About' } },
  { nativeId: 'doc:approach', path: '/company/approach', title: 'Our approach', body: 'How we cook. Never published.', image: { name: 'approach.jpg', file: 'other.jpg', alt: 'Approach' } },
];
const githubItems = ['basics', 'compost', 'seeds', 'pruning', 'night', 'grow-lamps'].map((slug, i) => ({ nativeId: `lesson:${slug}`, path: `/lessons/${slug}`, title: `Lesson ${slug}`, body: `Lesson ${i + 1} text.`, ...(i % 2 === 0 ? { image: { name: `${slug}.jpg`, file: i % 4 === 0 ? 'road.jpg' : 'other.jpg', alt: slug } } : {}) }));
await h.writeExtra('gdocs', gdocsItems('About v1.'), 'g1');
await h.writeExtra('github', githubItems, 'c1');

async function channel(name) {
  const prefix = name === 'preview' ? 'preview/' : '';
  const got = await h.store.get(`refs/${name}.json`);
  if (got.status !== 'ok') return null;
  const ref = JSON.parse(got.body.toString('utf8'));
  const sr = JSON.parse((await h.store.get(`${prefix}site-releases/${ref.site_release}.json`)).body.toString('utf8'));
  const cr = JSON.parse((await h.store.get(`${prefix}content-releases/${sr.content_release}.json`)).body.toString('utf8'));
  return { ref, sr, entries: cr.entries };
}
const identity = (entries) => Object.fromEntries(Object.entries(entries).map(([p, e]) => [p, JSON.stringify({ page: e.page_id, body: e.body, media: e.media })]));
const quiet = async (fn) => {
  const error = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = error;
  }
};
const mustCli = async (name, args = [], extra = {}) => {
  const out = await quiet(() => h.cli(name, args, extra));
  if (out.code !== 0) throw new Error(`setup ${name} failed: ${JSON.stringify(out.json)?.slice(0, 800)}`);
  return out.json;
};

// ---------------------------------------------------------------- setup (not measured)
log('setup: sync, full preview, publish all but the unpublished pages, then an unpublished About edit');
await mustCli('sync');
await mustCli('preview');
const UNPUBLISHED = ['/company/approach', '/lessons/grow-lamps'];
const first = await channel('preview');
await mustCli('publish', Object.entries(first.entries).filter(([p]) => !UNPUBLISHED.includes(p)).map(([, e]) => e.page_id), { expect: first.ref.site_release });
await h.writeExtra('gdocs', gdocsItems('About v2, an unpublished edit.'), 'g2');
await mustCli('sync', [], { source: 'gdocs' });
await mustCli('preview');
const setupPreview = await channel('preview');
environment.previewPages = Object.keys(setupPreview.entries).length;
environment.livePages = Object.keys((await channel('live')).entries).length;
log(`setup done: preview ${environment.previewPages} pages, live ${environment.livePages}`);

// Reset the process-level capability cache (W1) so that the first measured operation is cold.
async function resetProcessCaches() {
  try {
    const mod = await import('../../dist/store/capability-cache.js');
    mod.clearCapabilityCache?.();
    return true;
  } catch {
    return false; // engine without a process-level cache (baseline)
  }
}
environment.capabilityCacheReset = await resetProcessCaches();

// ---------------------------------------------------------------- measurement helpers
const runs = [];
const checks = [];
async function findReport(id) {
  for (let i = 0; i < 40; i++) {
    const file = (await readdir(REPORTS)).find((f) => f.includes(id.replace(/[^A-Za-z0-9_-]/g, '_')));
    if (file) {
      try {
        return JSON.parse(await readFile(path.join(REPORTS, file), 'utf8'));
      } catch {
        // being written
      }
    }
    await sleep(25);
  }
  return null;
}
async function measured(meta, fn) {
  const mark = proxy.log.length;
  const loadBefore = os.loadavg()[0];
  const bansBefore = bans.count;
  const start = performance.now();
  const out = await fn();
  const wallMs = Math.round(performance.now() - start);
  const record = { ...meta, wallMs, loadBefore, loadAfter: os.loadavg()[0], state: out.state, code: out.code ?? null, id: out.id, report: null, storage: null, bans: bans.count - bansBefore };
  record.report = out.id ? await findReport(out.id) : null;
  record.storage = summarizeLog(proxy.log.slice(mark, out.markEnd ?? proxy.log.length));
  runs.push(record);
  log(`${meta.scenario} #${meta.rep}${meta.cold ? ' (cold)' : ''} ${meta.step}: ${out.state}${record.code ? ` ${record.code}` : ''}, ${wallMs} ms wall, engine ${record.report?.totalMs ?? '?'} ms, ${record.storage.requests} store requests${record.storage.throttled ? `, ${record.storage.throttled}×429` : ''}`);
  return { record, out };
}
// Unrelated pages (Docs/Git sources) must stay identical in the preview.
async function checkUnrelated(scenario, rep, before) {
  const after = await channel('preview');
  const was = identity(before.entries);
  const now = identity(after.entries);
  const outside = Object.keys(was).filter((p) => !p.startsWith('/articles'));
  const check = { scenario, rep, watched: outside.length, kept: outside.filter((p) => now[p] === was[p]).length, missing: outside.filter((p) => now[p] === undefined) };
  checks.push(check);
  if (check.kept !== check.watched) log(`CHECK FAILED ${scenario} #${rep}: ${JSON.stringify(check)}`);
  return after;
}
const pageIdAt = async (chan, alias) => (await channel(chan)).entries[alias]?.page_id ?? null;

// ---- integration (Drupal editor) path
async function pollCommand(commandId, timeoutMs = 300_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { json } = await h.api('GET', `/commands/${commandId}`);
    if (['preview-ready', 'succeeded', 'failed', 'precommit-rejected'].includes(json.state)) return json;
    if (Date.now() > deadline) throw new Error(`command ${commandId} still ${json.state}`);
    await sleep(20);
  }
}
async function intUpdate(pages) {
  const posted = await h.api('POST', '/commands', { kind: 'update-preview', idempotencyKey: h.key('upd'), actor: h.actor('update-preview', pages), pages });
  if (posted.status !== 202) throw new Error(`update not accepted: ${posted.text.slice(0, 400)}`);
  const cmd = await pollCommand(posted.json.commandId);
  return { id: posted.json.commandId, state: cmd.state, code: cmd.error?.code ?? null, cmd };
}
async function intConfirm(targetId, pages) {
  const posted = await h.postConfirm(targetId, pages);
  if (posted.status !== 202 && posted.status !== 200) return { id: null, state: `http-${posted.status}`, code: posted.json?.error?.code ?? null };
  const cmd = await pollCommand(posted.json.commandId);
  return { id: posted.json.commandId, state: cmd.state, code: cmd.error?.code ?? null, cmd };
}
async function intPublish(recordId, pages) {
  const posted = await h.postPublish(recordId, pages);
  if (posted.status !== 202 && posted.status !== 200) return { id: null, state: `http-${posted.status}`, code: posted.json?.error?.code ?? null };
  const cmd = await pollCommand(posted.json.commandId);
  return { id: posted.json.commandId, state: cmd.state, code: cmd.error?.code ?? null, cmd };
}

// ---- admin path
let admin = null;
let client = null;
if (PATH_KIND === 'admin') {
  const { startAdminServer } = await import('../../dist/admin/server.js');
  const { signIn } = await import('../../test/admin/helpers.js');
  const token = `bench-${randomBytes(12).toString('hex')}`;
  admin = await startAdminServer({ configFile: h.project.file, port: 0, token, history: false, env: { ...process.env, FOLIWAKE_ADMIN_TIMINGS_DIR: REPORTS, FLOW_EXTRA_TOKEN: process.env.FLOW_EXTRA_TOKEN, FLOW_FIXTURE_TOKEN: process.env.FLOW_FIXTURE_TOKEN } });
  client = await signIn({ port: admin.port, origin: admin.origin, token });
}
async function pollJob(jobId, timeoutMs = 300_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const got = await client.get(`/api/sites/a/operations/${jobId}`);
    if (got.json?.state && got.json.state !== 'running') return got.json;
    if (Date.now() > deadline) throw new Error(`job ${jobId} still running`);
    await sleep(20);
  }
}
async function adminPreview({ sync = true } = {}) {
  const started = await client.post('/api/sites/a/preview', sync ? { syncFirst: ['drupal'], scope: 'site' } : { scope: 'site' });
  if (started.status !== 202) throw new Error(`preview not accepted: ${started.text.slice(0, 400)}`);
  const job = await pollJob(started.json.job.id);
  return { id: job.id, state: job.state, code: job.code, job };
}
async function adminPublish(pages, previewJob) {
  const sources = Object.fromEntries(Object.entries(previewJob.result?.inputs ?? {}).map(([k, v]) => [k, v?.snapshot ?? null]));
  const started = await client.post('/api/sites/a/publish', { pages, expect: { preview: previewJob.result.siteRelease, sources } });
  if (started.status !== 202) return { id: null, state: `http-${started.status}`, code: started.json?.error?.code ?? null };
  const job = await pollJob(started.json.job.id);
  return { id: job.id, state: job.state, code: job.code, job };
}

// One "update" on the selected path after a Drupal edit of `uuids`; then optionally publish the first.
async function update(scenario, rep, uuids, { cold = false, publish = false } = {}) {
  const before = await channel('preview');
  const pages = uuids.map((uuid) => ({ uuid, lang: 'en' }));
  if (PATH_KIND === 'integration') {
    if (uuids.length > 1) {
      // Two simultaneous edits: both commands submitted at once; measured individually.
      const marks = proxy.log.length;
      const start = performance.now();
      const both = await Promise.all(pages.map((p) => intUpdate([p]).then((out) => ({ out, wallMs: Math.round(performance.now() - start) }))));
      for (const [i, { out, wallMs }] of both.entries()) {
        const report = await findReport(out.id);
        runs.push({ path: PATH_KIND, scenario, rep, step: `update-preview-${i + 1}`, cold, wallMs, state: out.state, code: out.code, id: out.id, report, storage: i === 0 ? summarizeLog(proxy.log.slice(marks)) : null, concurrent: true, loadBefore: os.loadavg()[0] });
        log(`${scenario} #${rep} update-preview-${i + 1}: ${out.state}${out.code ? ` ${out.code}` : ''}, ${wallMs} ms wall (both submitted together), engine ${report?.totalMs ?? '?'} ms`);
      }
      await checkUnrelated(scenario, rep, before);
      return;
    }
    const { out } = await measured({ path: PATH_KIND, scenario, rep, step: 'update-preview', cold }, () => intUpdate(pages));
    await checkUnrelated(scenario, rep, before);
    if (!publish || out.state !== 'preview-ready') return;
    const conf = await measured({ path: PATH_KIND, scenario, rep, step: 'confirm-review', cold }, () => intConfirm(out.cmd.reviewTarget.targetId, pages));
    if (conf.out.state !== 'succeeded') return;
    const liveBefore = await channel('live');
    await measured({ path: PATH_KIND, scenario, rep, step: 'publish-reviewed', cold }, () => intPublish(conf.out.cmd.reviewRecord.recordId, pages));
    await checkLive(scenario, rep, liveBefore, [h.drupal.get(uuids[0]).alias]);
    return;
  }
  // admin
  if (uuids.length > 1) {
    const start = performance.now();
    const marks = proxy.log.length;
    // The dashboard refuses a second sync of the same source while one runs (409 SYNC_RUNNING), so the
    // second request is a preview without a sync, submitted at the same time (it queues behind the first).
    const both = await Promise.all([0, 1].map((i) => adminPreview({ sync: i === 0 }).then((out) => ({ out, wallMs: Math.round(performance.now() - start) }))));
    for (const [i, { out, wallMs }] of both.entries()) {
      const report = await findReport(out.id);
      runs.push({ path: PATH_KIND, scenario, rep, step: `preview-${i + 1}`, cold, wallMs, state: out.state, code: out.code, id: out.id, report, storage: i === 0 ? summarizeLog(proxy.log.slice(marks)) : null, concurrent: true, loadBefore: os.loadavg()[0] });
      log(`${scenario} #${rep} preview-${i + 1}: ${out.state}${out.code ? ` ${out.code}` : ''}, ${wallMs} ms wall (both submitted together), engine ${report?.totalMs ?? '?'} ms`);
    }
    await checkUnrelated(scenario, rep, before);
    return;
  }
  const { out } = await measured({ path: PATH_KIND, scenario, rep, step: 'preview', cold }, () => adminPreview());
  await checkUnrelated(scenario, rep, before);
  if (!publish || out.state !== 'succeeded') return;
  const alias = h.drupal.get(uuids[0]).alias;
  const pageId = await pageIdAt('preview', alias);
  const liveBefore = await channel('live');
  await measured({ path: PATH_KIND, scenario, rep, step: 'publish', cold }, () => adminPublish([pageId], out.job));
  await checkLive(scenario, rep, liveBefore, [alias]);
}
async function checkLive(scenario, rep, before, expected) {
  const after = await channel('live');
  const changed = Object.keys({ ...after.entries, ...before.entries }).filter((p) => JSON.stringify(after.entries[p]) !== JSON.stringify(before.entries[p]));
  const ok = changed.length > 0 && changed.every((p) => expected.includes(p) || p === '/articles');
  checks.push({ scenario, rep, live: true, changed, ok, unpublishedStillOff: UNPUBLISHED.every((p) => after.entries[p] === undefined) });
  if (!ok) log(`LIVE CHECK ${scenario} #${rep}: changed ${changed.join(' ') || '(nothing)'}`);
}

// ---------------------------------------------------------------- scenarios
let edit = 0;
const nextArticle = () => articles[2 + (edit++ % (articles.length - 2))]; // never A/B (harness specials)
try {
  if (want('title')) {
    for (let rep = 1; rep <= WARM + 1; rep++) {
      const uuid = nextArticle();
      await h.save(uuid, { title: `${h.drupal.get(uuid).title.replace(/ \(t\d+\)$/, '')} (t${rep})` });
      await update('title', rep, [uuid], { cold: rep === 1, publish: true });
    }
  }
  if (want('nochange')) for (let rep = 1; rep <= REPS; rep++) await update('nochange', rep, [nextArticle()]);
  if (want('body')) {
    for (let rep = 1; rep <= REPS; rep++) {
      const uuid = nextArticle();
      await h.save(uuid, { body: body(Number(h.drupal.get(uuid).nid) - 10, `Edited body ${rep}.`) });
      await update('body', rep, [uuid]);
    }
  }
  if (want('image')) {
    for (let rep = 1; rep <= REPS; rep++) {
      const uuid = nextArticle();
      const a = h.drupal.get(uuid);
      // Same file entity and file name, new bytes ("replaced in place"), no new node revision.
      const bytes = images[16 + ((rep - 1) % 8)];
      await writeFile(path.join(h.upstreamDir, a.image.bytes), bytes);
      await h.saveInPlace(uuid, { image: { ...a.image, sha256: await sha(bytes) } });
      await update('image', rep, [uuid]);
    }
  }
  if (want('alias')) {
    for (let rep = 1; rep <= REPS; rep++) {
      const uuid = nextArticle();
      await h.save(uuid, { alias: `/articles/moved-${rep}-${randomBytes(2).toString('hex')}` });
      await update('alias', rep, [uuid]);
    }
  }
  if (want('list')) {
    for (let rep = 1; rep <= REPS; rep++) {
      // List membership: a new article appears in the list.
      const n = 40 + rep;
      const uuid = uuidOf(n);
      h.drupal.set(uuid, { uuid, nid: 10 + n, vid: 1, changed: 2000, format: 'basic_html', alias: `/articles/new-${n}`, title: `New article ${n}`, body: body(n), linkTo: null, image: await setImage(n, (n % 16)), draft: false, eligible: true });
      articles.push(uuid);
      await h.writeConnector();
      await update('list', rep, [uuid]);
    }
  }
  if (want('concurrent')) {
    for (let rep = 1; rep <= REPS; rep++) {
      const x = nextArticle();
      const y = nextArticle();
      await h.save(x, { title: `${h.drupal.get(x).title} (c${rep}x)` });
      await h.save(y, { title: `${h.drupal.get(y).title} (c${rep}y)` });
      await update('concurrent', rep, [x, y]);
    }
  }
} catch (error) {
  log(`FAILED: ${error instanceof Error ? error.message : String(error)}`);
  environment.failure = error instanceof Error ? error.message.slice(0, 2000) : String(error);
  process.exitCode = 1;
} finally {
  environment.loadAtEnd = os.loadavg();
  environment.bans = bans.count;
  await writeFile(path.join(WORK, 'results.json'), `${JSON.stringify({ environment, checks, runs }, null, 2)}\n`);
  log(`results: ${path.join(WORK, 'results.json')}`);
  await admin?.close();
  if (values.keep) {
    environment.kept = true;
    log(`bucket ${environment.bucket} kept`);
    await h.service?.close();
  } else {
    await h.close(); // deletes the bucket (through the proxy) and the project
  }
  await proxy.close();
  varnish.close();
  setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref();
}
