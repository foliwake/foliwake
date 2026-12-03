#!/usr/bin/env node
// Sync benchmark of a google-drive-markdown source shaped like a
// lessons folder (default 73 pages, 250 images of ~400 KB, ~100 MB), on the
// connector's FAKE Drive (test/plugins/google-drive-markdown/helpers.js) served
// over HTTPS on 127.0.0.1 under the real Google host names. TEST/BENCH-ONLY:
// no real Google API, no store beyond memory, state in a temporary folder.
//
//   node tools/perf/gdrive-sync.mjs [--pages 73] [--images 250] [--image-kb 400]
//        [--latency-ms 0] [--change 3] [--out file.json]
//
// Runs, in order, with phase timings (the engine's FOLIWAKE_TIMINGS recorder):
//   cold      first sync of an empty state (every page and image read)
//   unchanged the same upstream again
//   changed   after editing the text of --change pages
// --latency-ms adds that delay to every Drive request (Drive's round trip).
// Prints one summary line per run (wall ms, Drive requests, downloads, the
// heaviest phases) and writes the full timing reports to --out.
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import sharp from 'sharp';

const { values } = parseArgs({
  options: {
    pages: { type: 'string', default: '73' },
    images: { type: 'string', default: '250' },
    'image-kb': { type: 'string', default: '400' },
    'latency-ms': { type: 'string', default: '0' },
    change: { type: 'string', default: '3' },
    'bad-page': { type: 'boolean', default: false },
    out: { type: 'string' },
  },
});
const PAGES = Number(values.pages);
const IMAGES = Number(values.images);
const IMAGE_KB = Number(values['image-kb']);
const LATENCY = Number(values['latency-ms']);
const CHANGE = Number(values.change);

process.env.FOLIWAKE_HOST_LEDGER_DIR ??= await mkdtemp(path.join(os.tmpdir(), 'foliwake-bench-ledger-'));
const { DriveTree, makeDrive, makeServiceAccount, page } = await import('../../test/plugins/google-drive-markdown/helpers.js');
const { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } = await import('../../test/plugins/google-docs/loopback-google.js');
const { setup, dbIn, cleanupAll } = await import('../../test/publish/helpers.js');
const { NO_PUBLISHED, makeSite } = await import('../../test/sources/helpers.js');
const { HostLedger } = await import('../../dist/sources/acquisition/ledger.js');
const { syncSource } = await import('../../dist/sources/coordinator.js');
const { loadRegistry } = await import('../../dist/sources/registry.js');
const { withTimings } = await import('../../dist/observability/timings.js');

/** A photo-like JPEG of about `kb` KB (a gradient with noise; unique per seed). */
async function photo(seed, kb) {
  const width = 1600;
  const height = 1200;
  const raw = Buffer.alloc(width * height * 3);
  let x = seed * 2654435761;
  for (let i = 0; i < raw.length; i += 3) {
    x = (x * 1103515245 + 12345) >>> 0;
    const p = i / 3;
    const noise = (x >>> 24) % 48;
    raw[i] = ((p % width) * 255) / width + noise;
    raw[i + 1] = (Math.floor(p / width) * 255) / height + noise;
    raw[i + 2] = (seed * 37 + noise) % 256;
  }
  let quality = 70;
  for (;;) {
    const bytes = await sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality }).toBuffer();
    if (bytes.byteLength <= kb * 1024 * 1.1 || quality <= 20) return bytes;
    quality -= 10;
  }
}

// ---------------------------------------------------------------- fixture: lessons/<topic>/<page>.md, images beside each topic
const SA = makeServiceAccount();
const spec = { 'index.md': page('lessons-home', 'Lessons', 'Start here.', { path: '/lessons' }) };
const perPage = Math.ceil(IMAGES / PAGES);
let made = 0;
const imageBytes = [];
const base = await photo(1, IMAGE_KB);
for (let p = 0; p < PAGES - 1; p += 1) {
  const topic = `topic-${String(Math.floor(p / 8)).padStart(2, '0')}`;
  const refs = [];
  for (let i = 0; i < perPage && made < IMAGES; i += 1, made += 1) {
    // Unique bytes per image without encoding 250 photos: a JPEG comment segment after SOI.
    const tag = Buffer.from(`image ${made}`);
    const com = Buffer.concat([Buffer.from([0xff, 0xfe, 0, tag.byteLength + 2]), tag]);
    const bytes = Buffer.concat([base.subarray(0, 2), com, base.subarray(2)]);
    imageBytes.push(bytes.byteLength);
    spec[`${topic}/images/p${p}-${i}.jpg`] = bytes;
    refs.push(`![Figure ${i}](images/p${p}-${i}.jpg)`);
  }
  const links = p > 0 ? `\n\nSee [the previous lesson](/lessons/l${p - 1}).` : '';
  spec[`${topic}/l${p}.md`] = page(`l${p}`, `Lesson ${p}`, `${'Text of the lesson. '.repeat(40)}\n\n${refs.join('\n\n')}${links}`);
}
const tree = new DriveTree(spec);
const drive = makeDrive(tree, SA);
const slow = LATENCY > 0 ? async (url, init) => (await new Promise((r) => setTimeout(r, LATENCY)), drive.fetch(url, init)) : drive.fetch;
const server = await startLoopbackGoogle(slow);
const restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });

const { ws } = await setup().then((ready) => (ready.publisher.close(), ready));
const registryPath = path.join(ws, 'foliwake.plugins.json');
await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ shipped: 'google-drive-markdown' }] }));
const registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: registryPath } });
const site = {
  ...makeSite({ dir: ws, registry, sources: [{ id: 'lessons', plugin: 'google-drive-markdown', owns: ['/lessons'], settings: { auth: 'service-account', folderId: tree.root }, credentials: { serviceAccountKey: 'DRIVE_SA_KEY' } }] }),
  dbPath: dbIn(ws),
};
const ledger = new HostLedger({ dir: null });
const totalMb = (imageBytes.reduce((a, b) => a + b, 0) / 1024 / 1024).toFixed(1);
console.log(`fixture: ${PAGES} pages, ${IMAGES} images (${totalMb} MB), latency ${LATENCY} ms per Drive request`);

const reports = [];
async function run(label) {
  const before = drive.requests.length;
  const downloadsBefore = drive.downloads().length;
  let report;
  const result = await withTimings('sync', () => syncSource(site, 'lessons', { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env: { DRIVE_SA_KEY: SA.json } }), (r) => {
    report = r;
  });
  if (result.status !== 'selected' && result.status !== 'unchanged') throw new Error(`${label}: ${result.status} ${result.code} ${result.message}`);
  const top = report.phases
    .filter((p) => p.path.split('/').length <= 4)
    .sort((a, b) => b.totalMs - a.totalMs)
    .slice(0, 8)
    .map((p) => `${p.path.replace(/^sync\/acquire\//, '')}=${Math.round(p.totalMs)}ms×${p.count}`)
    .join(' ');
  const scope = result.scope ? ` mode=${result.scope.mode} read=${result.scope.read.length} retained=${result.scope.retained.length}${result.scope.fallback ? ` fallback=${result.scope.fallback.code}` : ''}` : '';
  console.log(`${label.padEnd(10)} ${String(Math.round(report.totalMs)).padStart(7)} ms  requests=${drive.requests.length - before} downloads=${drive.downloads().length - downloadsBefore}${scope}\n           ${top}`);
  reports.push({ label, status: result.status, report, scope: result.scope ?? null });
}

try {
  await run('cold');
  await run('unchanged');
  for (let p = 1; p <= CHANGE; p += 1) {
    const topic = `topic-${String(Math.floor(p / 8)).padStart(2, '0')}`;
    const id = tree.idOf(`${topic}/l${p}.md`);
    tree.set(`${topic}/l${p}.md`, Buffer.from(tree.files[id].bytes).toString('utf8').replace('Text of the lesson.', `Edited ${Date.now()}.`));
  }
  await run('changed');
  if (values['bad-page']) {
    // A new page without a front-matter id (a lessons source).
    tree.add('mytest.md', '---\ntitle: My test\n---\n\n# My test\n');
    await run('bad-page').catch((error) => console.log(`bad-page  ${error.message}`));
  }
  if (values.out) await writeFile(values.out, JSON.stringify({ pages: PAGES, images: IMAGES, latencyMs: LATENCY, change: CHANGE, reports }, null, 2));
} finally {
  restore();
  await server.close();
  await cleanupAll();
}
