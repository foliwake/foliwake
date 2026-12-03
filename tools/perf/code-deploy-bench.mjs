#!/usr/bin/env node
// Code deploy benchmark (MEASUREMENT ONLY; local SeaweedFS, `pnpm store:up`):
//
//   node tools/perf/code-deploy-bench.mjs --work <dir> [--pages 75] [--images 2] [--image-px 900] [--rtt-ms 50]
//        [--mbps 0] [--deploys 2] [--history 0] [--code-files 0] [--label x] [--keep]
//
// A site of --pages Markdown pages, each with --images generated images (variants are encoded
// once, during the setup), is published live and previewed WITHOUT injected latency. Then the
// frontend gets a new commit and `code.deploy` (prepare → rebuild every page in preview → gates →
// release) runs --deploys times in this process through core, with every store request going
// through tools/perf/latency-proxy.mjs at --rtt-ms SIMULATED round-trip time (and, with --mbps,
// a SIMULATED per-request transfer rate). Finally one page is edited and `preview` (the content
// preview update) runs through the CLI under the same latency.
//
// For each measured step: wall time, the engine's timing report (phases, counters) and the proxy's
// request log summary (requests by op and key class, bytes). Prints a Markdown summary and writes
// <work>/results.json. Numbers are SIMULATED latency on a local store, not R2 measurements.
import { execFileSync, spawn } from 'node:child_process';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { startLatencyProxy, summarizeLog } from './latency-proxy.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(REPO, 'src/cli/foliwake.js');
const { values } = parseArgs({
  options: {
    work: { type: 'string' },
    pages: { type: 'string', default: '75' },
    images: { type: 'string', default: '2' },
    'image-px': { type: 'string', default: '900' },
    history: { type: 'string', default: '0' },
    'code-files': { type: 'string', default: '0' },
    'rtt-ms': { type: 'string', default: '50' },
    mbps: { type: 'string', default: '0' },
    deploys: { type: 'string', default: '2' },
    label: { type: 'string', default: '' },
    endpoint: { type: 'string', default: 'http://127.0.0.1:8333' },
    keep: { type: 'boolean', default: false },
  },
});
if (!values.work) {
  console.error('usage: code-deploy-bench.mjs --work <dir> [--pages 75] [--images 2] [--rtt-ms 50] [--mbps 0] [--deploys 2]');
  process.exit(2);
}
const WORK = path.resolve(values.work);
const PAGES = Number(values.pages);
const IMAGES = Number(values.images);
const RTT = Number(values['rtt-ms']);
const MBPS = Number(values.mbps);
const IMAGE_PX = Number(values['image-px']); // image widths are IMAGE_PX … 2 × IMAGE_PX
const sharp = createRequire(path.join(REPO, 'package.json'))('sharp');

const { createCliRuntime } = await import(path.join(REPO, 'dist/cli/core-runtime.js'));
const { closeCore, createOperatorCaller } = await import(path.join(REPO, 'dist/core/index.js'));
const { withTimings } = await import(path.join(REPO, 'dist/observability/timings.js'));
const { deleteTestBucket, localStoreConfig } = await import(path.join(REPO, 'test/store/helpers.js'));

// ---------------------------------------------------------------- fixture
let seed = 4242;
const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
async function image(i) {
  const png = i % 4 !== 0;
  const width = IMAGE_PX + Math.floor(random() * IMAGE_PX);
  const height = Math.floor(width * (0.55 + random() * 0.3));
  const raw = Buffer.alloc(width * height * 3);
  const a = random() * 255;
  const b = random() * 255;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      const block = ((x >> 6) + (y >> 6)) & 1;
      raw[o] = (a + x / 8 + block * 40 + random() * 6) & 255;
      raw[o + 1] = (b + y / 8 + random() * 6) & 255;
      raw[o + 2] = ((x ^ y) / 16 + random() * 6) & 255;
    }
  }
  const pixels = sharp(raw, { raw: { width, height, channels: 3 } });
  return { name: `img-${String(i).padStart(3, '0')}.${png ? 'png' : 'jpg'}`, bytes: png ? await pixels.png({ compressionLevel: 6 }).toBuffer() : await pixels.jpeg({ quality: 85 }).toBuffer() };
}

const page = (p, names, note = '') => `---\nid: lesson-${p}\npath: /lessons/lesson-${p}\ntitle: Lesson ${p}\n---\n\n# Lesson ${p}\n\n${note}${names.map((name, k) => `## Section ${k + 1}\n\nSome text for section ${k + 1} of lesson ${p}. ${'Words of the lesson. '.repeat(40)}\n\n![Figure ${k + 1}](images/${name})\n`).join('\n')}`;

async function fixture(endpoint) {
  await rm(WORK, { recursive: true, force: true });
  const content = path.join(WORK, 'content');
  await mkdir(path.join(content, 'images'), { recursive: true });
  let bytes = 0;
  const pages = [];
  for (let p = 0; p < PAGES; p++) {
    const names = [];
    for (let k = 0; k < IMAGES; k++) {
      const img = await image(p * IMAGES + k);
      bytes += img.bytes.length;
      names.push(img.name);
      await writeFile(path.join(content, 'images', img.name), img.bytes);
    }
    pages.push(names);
    await writeFile(path.join(content, `lesson-${p}.md`), page(p, names));
  }
  const frontend = path.join(WORK, 'frontend');
  await mkdir(frontend, { recursive: true });
  for (const dir of ['components', 'scripts', 'styles']) await cp(path.join(REPO, dir), path.join(frontend, dir), { recursive: true });
  // --code-files extra built chunks (a bundled frontend ships hundreds): small JS files every code release lists.
  const chunks = Number(values['code-files']);
  if (chunks > 0) await mkdir(path.join(frontend, 'scripts', 'chunks'), { recursive: true });
  for (let c = 0; c < chunks; c++) {
    const source = `export const chunk${c} = ${JSON.stringify('x'.repeat(2000 + c))};\n`;
    await writeFile(path.join(frontend, 'scripts', 'chunks', `chunk-${c}.js`), source);
  }
  const git = (...args) => execFileSync('git', ['-C', frontend, '-c', 'user.name=bench', '-c', 'user.email=bench@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'Frontend');
  const site = {
    id: 'bench',
    code: { root: './frontend', repository: null, defaultBranch: 'main' },
    sources: [{ id: 'content', plugin: 'local-markdown', owns: ['/'], settings: { root: './content' } }],
    storage: { endpoint, bucket: `foliwake-test-bench-${Date.now().toString(36)}` },
    stateDir: './state',
    liveHosts: ['bench.localhost'],
    previewBaseHost: 'preview.bench.localhost',
  };
  const file = path.join(WORK, 'foliwake.config.json');
  await writeFile(file, `${JSON.stringify({ version: 1, sites: [site] }, null, 2)}\n`);
  return { file, frontend, content, git, pages, sourceMiB: bytes / 1048576, bucket: site.storage.bucket };
}

// ---------------------------------------------------------------- run
const target = new URL(values.endpoint);
const proxy = await startLatencyProxy({ targetPort: Number(target.port || 80), targetHost: target.hostname, rttMs: 0 });
const fx = await fixture(proxy.origin);
const env = { ...process.env, FOLIWAKE_SETTLE_DELAY_MS: '20' };
// Asynchronous: the proxy runs in this process, so a synchronous child would block its requests.
const cli = (args, extraEnv = {}) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [CLI, ...args, '--config', fx.file, '--site', 'bench', '--json'], { env: { ...env, ...extraEnv } });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => (stdout += c));
  child.stderr.on('data', (c) => (stderr += c));
  child.on('error', reject);
  child.on('close', (status) => (status === 0 || status === 3 ? resolve({ status, stdout, stderr }) : reject(new Error(`${args.slice(0, 3).join(' ')}… exited ${status}: ${stdout.slice(0, 2000)} ${stderr.slice(0, 2000)}`))));
});
async function withCore(fn) {
  const runtime = createCliRuntime({ configFile: fx.file, contentFolder: null, debug: false });
  try {
    return await fn(createOperatorCaller(runtime));
  } finally {
    await closeCore(runtime);
  }
}

// The engine's commit, or its folder name for an exported tree without Git.
function engineLabel() {
  try {
    return execFileSync('git', ['-C', REPO, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return path.basename(REPO);
  }
}

const ids = Array.from({ length: PAGES }, (_, p) => `lesson-${p}`);
const setupStart = performance.now();
await withCore(async (core) => {
  const accepted = await core.code.prepare({ site: 'bench' });
  const op = await core.operations.wait({ site: 'bench', id: accepted.id, until: 'delivery', timeoutMs: 600_000 });
  if (op.state !== 'succeeded') throw new Error(`code prepare: ${JSON.stringify(op)}`);
});
await cli(['publish', ...ids]);
await cli(['preview']);
// A site with a history: --history content publications of one edited page each (the live chain grows by one each).
for (let h = 1; h <= Number(values.history); h++) {
  const p = h % PAGES;
  await writeFile(path.join(fx.content, `lesson-${p}.md`), page(p, fx.pages[p], `History edit ${h}.\n\n`));
  await cli(['publish', `lesson-${p}`]);
  if (h % 25 === 0) console.error(`history: ${h} publications`);
}
const setupMs = performance.now() - setupStart;

const results = { label: values.label, date: new Date().toISOString(), engine: engineLabel(), pages: PAGES, imagesPerPage: IMAGES, sourceMiB: Number(fx.sourceMiB.toFixed(1)), rttMs: RTT, mbps: MBPS, setupMs: Math.round(setupMs), steps: [] };
proxy.setLink({ rttMs: RTT, mbps: MBPS });

const deploys = Number(values.deploys);
for (let d = 1; d <= deploys; d++) {
  await writeFile(path.join(fx.frontend, 'styles', 'styles.css'), `${await readFile(path.join(fx.frontend, 'styles', 'styles.css'), 'utf8')}\n/* deploy ${d} */\n`);
  fx.git('add', '-A');
  fx.git('commit', '-q', '-m', `deploy ${d}`);
  const rev = fx.git('rev-parse', 'HEAD');
  const mark = proxy.log.length;
  const start = performance.now();
  let report = null;
  const answer = await withCore((core) => withTimings('code.deploy', () => core.code.deploy({ site: 'bench', rev, sequence: d + 10 }), (r) => { report = r; }));
  const wallMs = performance.now() - start;
  results.steps.push({ step: `code deploy #${d}`, wallMs: Math.round(wallMs), result: answer.result, code: answer.code, gates: answer.gates.map((g) => `${g.gate}:${g.ok}`), timings: answer.timings ?? null, report, storage: summarizeLog(proxy.log.slice(mark)) });
  if (answer.result !== 'released') throw new Error(`deploy ${d}: ${JSON.stringify(answer).slice(0, 3000)}`);
  console.error(`deploy #${d}: ${Math.round(wallMs)} ms, ${proxy.log.length - mark} requests`);
}

// The content preview update: one page edited, `preview` of every page (the default) through the CLI.
const edited = path.join(fx.content, 'lesson-0.md');
await writeFile(edited, page(0, fx.pages[0], 'An edited paragraph.\n\n'));
{
  const mark = proxy.log.length;
  const timingsFile = path.join(WORK, 'preview-timings.json');
  const start = performance.now();
  await cli(['preview'], { FOLIWAKE_TIMINGS_FILE: timingsFile });
  const wallMs = performance.now() - start;
  const report = JSON.parse(await readFile(timingsFile, 'utf8'));
  results.steps.push({ step: 'content preview (1 page edited)', wallMs: Math.round(wallMs), report, storage: summarizeLog(proxy.log.slice(mark)) });
  console.error(`preview: ${Math.round(wallMs)} ms, ${proxy.log.length - mark} requests`);
}

proxy.setLink({ rttMs: 0, mbps: 0 });
await writeFile(path.join(WORK, 'results.json'), `${JSON.stringify(results, null, 2)}\n`);

// ---------------------------------------------------------------- summary
const mib = (n) => (n / 1048576).toFixed(1);
const out = [`## Code deploy bench ${results.label} (engine ${results.engine}, ${PAGES} pages × ${IMAGES} images, ${results.sourceMiB} MiB sources, SIMULATED ${RTT} ms RTT${MBPS ? `, ${MBPS} Mbit/s per request` : ''})`, ''];
out.push('| step | wall s | requests | GET | PUT | HEAD | up MiB | down MiB | req/page |', '|---|---:|---:|---:|---:|---:|---:|---:|---:|');
for (const s of results.steps) out.push(`| ${s.step} | ${(s.wallMs / 1000).toFixed(1)} | ${s.storage.requests} | ${s.storage.byOp.GET ?? 0} | ${s.storage.byOp.PUT ?? 0} | ${s.storage.byOp.HEAD ?? 0} | ${mib(s.storage.up)} | ${mib(s.storage.down)} | ${(s.storage.requests / PAGES).toFixed(1)} |`);
for (const s of results.steps) {
  out.push('', `### ${s.step}: phases (wall ms, inclusive; concurrent work inside a phase is summed)`, '');
  for (const p of s.report?.phases ?? []) {
    const depth = p.path.split('/').length - 1;
    if (depth > 4) continue;
    const c = p.counters;
    const reqs = c['store.logical'] ?? 0;
    out.push(`${'  '.repeat(depth)}- ${p.path.split('/').at(-1)}: ${Math.round(p.totalMs)} ms ×${p.count}${reqs ? ` — ${reqs} store calls (get ${c['store.logical.get'] ?? 0}, put ${c['store.logical.putcreateonly'] ?? 0}, head ${c['store.logical.head'] ?? 0}), ↓${mib(c['store.bytes.down'] ?? 0)} MiB ↑${mib(c['store.bytes.up'] ?? 0)} MiB` : ''}`);
  }
  out.push('', `requests by class: ${JSON.stringify(s.storage.byClass)}`);
}
console.log(out.join('\n'));

if (!values.keep) {
  await deleteTestBucket({ ...localStoreConfig(), endpoint: values.endpoint, bucket: fx.bucket }).catch((e) => console.error(`bucket cleanup: ${e.message}`));
  await rm(WORK, { recursive: true, force: true });
}
await proxy.close();
