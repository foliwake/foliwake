#!/usr/bin/env node
// One-page sync of a Google Docs folder (the sync half of «Preview this page» and `preview <page> --sync`)
// on the local engine, against fake Google over loopback HTTPS that answers each request after --latency
// ms (Google answers the dev server in ≈ 60–150 ms). A google-drive-markdown source with `docs: read` and
// file-ID identity holds --docs documents in --folders lesson folders, each with one image, plus a second
// source of Markdown pages (two sources: the content root is combined, as on the dev server). Per sample:
// one document is edited, synced by itself (`scope.items`), and the content root is opened (the pin of a
// preview). Prints p50/p95 of each and the median of every sync phase.
//
//   pnpm build && node bench/scoped-sync-measure.js [--docs 227] [--samples 7] [--latency 60] [--json]
//
// Writes only a temp folder (removed). No store, no network beyond loopback.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { withTimings } from '../dist/observability/timings.js';
import { HostLedger } from '../dist/sources/acquisition/ledger.js';
import { syncSource } from '../dist/sources/coordinator.js';
import { loadRegistry } from '../dist/sources/registry.js';
import { resolveContentRoot } from '../dist/sources/snapshots.js';
import { cleanupAll, dbIn, setup } from '../test/publish/helpers.js';
import { NO_PUBLISHED, makeSite } from '../test/sources/helpers.js';
import { loopbackNetwork, routeGoogleToLoopback, startLoopbackGoogle } from '../test/plugins/google-docs/loopback-google.js';
import { DocBuilder, makeDocsDrive } from '../test/plugins/google-drive-markdown/docs-helpers.js';
import { DOC_MIME, DriveTree, PNG, makeServiceAccount, page } from '../test/plugins/google-drive-markdown/helpers.js';

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? Number(args[args.indexOf(name) + 1]) : fallback);
const DOCS = option('--docs', 227);
const SAMPLES = option('--samples', 7);
const LATENCY = option('--latency', 60);
const FOLDERS = 12;
const SA = makeServiceAccount();
const env = { DRIVE_SA_KEY: SA.json };
const RULES = [{ match: '{topic}/{sub}/{lang}.md', path: '/lessons/{topic}/{sub}/{lang}', metadata: { lang: '{lang}' } }];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stats = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
  return { p50: Math.round(at(0.5)), p95: Math.round(at(0.95)) };
};

function lessonDoc(n, version, image) {
  const doc = new DocBuilder().title(`Lesson ${n}`);
  for (let p = 0; p < 12; p += 1) doc.text(`Paragraph ${p} of lesson ${n}, edit ${version}: the rules of the road, explained once more.`);
  doc.picture(image, `Picture of lesson ${n}`);
  return doc.json();
}

function driveTree() {
  const tree = new DriveTree({});
  tree.images = {};
  const ids = [];
  for (let n = 0; n < DOCS; n += 1) {
    const image = `https://lh7-rt.googleusercontent.com/docsz/lesson-${n}?key=fixture-key`;
    tree.images[image] = PNG;
    ids.push(tree.add(`topic-${n % FOLDERS}/sub-${n}/ru`, { mimeType: DOC_MIME, version: '1', doc: lessonDoc(n, 1, image), image }));
  }
  return { tree, ids };
}

async function site(ws, tree) {
  const registryPath = path.join(ws, 'foliwake.plugins.json');
  await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [{ shipped: 'google-drive-markdown' }] }));
  const registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: registryPath } });
  const docs = { id: 'lessons', plugin: 'google-drive-markdown', owns: ['/lessons'], settings: { auth: 'service-account', folderId: tree.root, identity: 'file-id', docs: 'read' }, credentials: { serviceAccountKey: 'DRIVE_SA_KEY' }, mappings: RULES };
  const notesTree = new DriveTree({ 'notes.md': page('notes', 'Notes', 'Notes.', { path: '/notes' }) }, 'notesRoot0000000000000xyz');
  Object.assign(tree.files, notesTree.files);
  const notes = { id: 'notes', plugin: 'google-drive-markdown', owns: ['/notes'], settings: { auth: 'service-account', folderId: notesTree.root }, credentials: { serviceAccountKey: 'DRIVE_SA_KEY' } };
  return { registry, site: { ...makeSite({ dir: ws, registry, sources: [docs, notes] }), dbPath: dbIn(ws) } };
}

async function main() {
  const { ws } = await setup().then((ready) => (ready.publisher.close(), ready));
  const { tree, ids } = driveTree();
  const drive = makeDocsDrive(tree, SA);
  const server = await startLoopbackGoogle(async (url, init) => (await delay(LATENCY), drive.fetch(url, init)));
  const restore = routeGoogleToLoopback({ port: server.port, ca: server.ca });
  try {
    const { registry, site: s } = await site(ws, tree);
    const ledger = new HostLedger({ dir: null });
    const sync = (source, extra = {}) => syncSource(s, source, { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, network: loopbackNetwork, env, ...extra });
    for (const source of ['lessons', 'notes']) {
      const first = await sync(source);
      if (first.status !== 'selected') throw new Error(`${source}: ${first.code} ${first.message}`);
    }
    const walls = [];
    const opens = [];
    const phases = new Map();
    for (let i = 0; i < SAMPLES; i += 1) {
      const id = ids[(i * 37) % ids.length];
      const file = tree.files[id];
      tree.files[id] = { ...file, version: String(i + 2), doc: lessonDoc(i, i + 2, file.image) };
      let t = performance.now();
      const result = await withTimings('sync', () => sync('lessons', { scope: { kind: 'items', nativeIds: [id] } }), (report) => {
        for (const p of report.phases) phases.set(p.path, [...(phases.get(p.path) ?? []), p.totalMs]);
      });
      walls.push(performance.now() - t);
      if (result.status !== 'selected') throw new Error(`sample ${i}: ${result.code} ${result.message}`);
      t = performance.now();
      const content = await withTimings('open', () => resolveContentRoot(s, { registry, persistIdentity: false }), (report) => {
        for (const p of report.phases) phases.set(p.path, [...(phases.get(p.path) ?? []), p.totalMs]);
      });
      opens.push(performance.now() - t);
      await content.dispose();
    }
    const median = Object.fromEntries([...phases].filter(([, v]) => v.length === SAMPLES).map(([k, v]) => [k, stats(v).p50]));
    const out = { docs: DOCS, samples: SAMPLES, latencyMs: LATENCY, syncMs: stats(walls), contentOpenMs: stats(opens), phasesP50: median };
    if (args.includes('--json')) console.log(JSON.stringify(out, null, 1));
    else {
      console.log(`${DOCS} documents, ${SAMPLES} samples, ${LATENCY} ms per Google request`);
      console.log(`one-document sync: p50 ${out.syncMs.p50} ms, p95 ${out.syncMs.p95} ms; content root open: p50 ${out.contentOpenMs.p50} ms`);
      for (const [k, v] of Object.entries(median)) if (v >= 5) console.log(`  ${k.padEnd(50)} ${String(v).padStart(7)} ms`);
    }
  } finally {
    restore();
    await server.close();
    await cleanupAll();
  }
}

await main();
