#!/usr/bin/env node
// W5 benchmark: the source sync of a Drupal "Update preview", before (full
// sync, e7cd995) and after (scoped update + media evidence), on the
// repository's JSON:API emulator served over HTTP on 127.0.0.1 (FAKE Drupal,
// local state; no store, no network beyond loopback). TEST/BENCH-ONLY.
//
//   node tools/perf/drupal-scoped.mjs --repo <tree> --out <file.json>
//        [--count 16] [--reps 5] [--latency-ms 0] [--scenarios unchanged,title,image,alias,fallback]
//
// --repo is the tree under test (its dist/, its plugins/drupal, its emulator).
// The same request is sent to both trees: syncSource(site, id, { scope, mediaEvidence });
// e7cd995 ignores both options and runs its full sync (what its worker does).
// Evidence is what the integration worker would pass: the requested article's
// file hashes and the en list's lead-image hashes (hash-on-read proofs; here
// computed from the emulator's bytes), mapped through the selected snapshot.
// Per sample: wall ms, CPU ms, HTTP requests by phase (discovery vs page vs
// media payload), bytes down, and the scope report. Cold (first sync of an
// empty state) is measured separately from warm samples.
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { repo: { type: 'string' }, out: { type: 'string' }, count: { type: 'string', default: '16' }, reps: { type: 'string', default: '5' }, 'latency-ms': { type: 'string', default: '0' }, scenarios: { type: 'string', default: 'unchanged,title,image,alias,fallback' } } });
if (!values.repo || !values.out) {
  console.error('usage: drupal-scoped.mjs --repo <tree> --out <file.json> [--count 16] [--reps 5] [--latency-ms 0]');
  process.exit(2);
}
const REPO = path.resolve(values.repo);
const COUNT = Number(values.count);
const REPS = Number(values.reps);
const LATENCY = Number(values['latency-ms']);
const imp = (rel) => import(pathToFileURL(path.join(REPO, rel)).href);

process.env.FOLIWAKE_LEDGER_DIR ??= await mkdtemp(path.join(os.tmpdir(), 'foliwake-bench-ledger-'));
const { HostLedger } = await imp('dist/sources/acquisition/ledger.js');
const { syncSource } = await imp('dist/sources/coordinator.js');
const { loadRegistry } = await imp('dist/sources/registry.js');
const { readSelection, snapshotDir } = await imp('dist/sources/snapshots.js');
const { withTimings } = await imp('dist/observability/timings.js');
const { makeSite, NO_PUBLISHED } = await imp('test/sources/helpers.js');
const { FakeDrupal, serveFakeDrupal } = await imp('test/plugins/drupal/fake-drupal.js');
const { installed, makePng } = await imp('test/plugins/drupal/helpers.js');
const scopedModule = await imp('dist/integration/scoped-update.js').catch(() => null);
const { loadSnapshotView } = await imp('dist/integration/binding.js');

const sha = (b) => createHash('sha256').update(b).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

// ---- fixture (as test/plugins/drupal/scoped-fixture.js; inlined so the e7cd995 tree runs it too)
function seed(drupal) {
  const articles = [];
  for (let i = 0; i < COUNT; i += 1) {
    const file = drupal.addFile({ filename: `a${i}.png`, mime: 'image/png', bytes: makePng(96, 96, (x, y) => [(x * 7 + i * 13) % 256, (y * 5 + i * 3) % 256, (i * 29) % 256], 0) });
    const media = drupal.addMedia({ en: { file, alt: `Picture ${i}` }, es: { file, alt: `Imagen ${i}` } });
    const previous = articles.at(-1);
    const link = i % 5 === 4 && previous ? ` See <a href="/node/${drupal.nodes.get(previous.id).nid}">the previous one</a>.` : '';
    const id = drupal.addArticle({ media, translations: { en: { title: `Article ${i}`, alias: `/articles/a-${i}`, body: `<p>Body of article ${i}.${link}</p><h2>More</h2><p>${'Text. '.repeat(40)}</p>` }, es: { title: `Artículo ${i}`, alias: `/articles/art-${i}`, body: `<p>Cuerpo del artículo ${i}.</p>` } } });
    articles.push({ id, media, file });
  }
  return articles;
}

const registry = await loadRegistry({ env: { FOLIWAKE_PLUGINS: installed.registryFile } });
const served = await serveFakeDrupal((base) => new FakeDrupal({ base }));
if (LATENCY > 0) {
  const inner = served.drupal.fetch.bind(served.drupal);
  served.drupal.fetch = async (...args) => {
    await sleep(LATENCY);
    return inner(...args);
  };
}
const drupal = served.drupal;
const articles = seed(drupal);
const work = await mkdtemp(path.join(os.tmpdir(), 'foliwake-bench-scoped-'));
const source = { id: 'articles', plugin: 'drupal', owns: ['/articles', '/es'], settings: { baseUrl: served.base, languages: [{ langcode: 'en' }, { langcode: 'es', listTitle: 'Artículos' }] }, operator: { allowPrivateHosts: ['127.0.0.1'] } };
const site = makeSite({ dir: work, registry, sources: [source] });
const ledger = new HostLedger({ dir: null });

/** The worker's evidence for an Update of `article` (en): its file hashes + the en list's lead-image hashes. */
async function evidenceFor(article) {
  if (!scopedModule) return undefined;
  const fileSha = (id) => sha(drupal.files.get(id).bytes);
  const node = drupal.nodes.get(article.id);
  const mediaFile = (m) => drupal.media.get(m)?.translations.en.file;
  const proofs = [{ uuid: article.id, lang: 'en', proof: { inputs: { media: node.media ? [{ file_uuid: mediaFile(node.media), sha256: fileSha(mediaFile(node.media)) }] : [] } } }];
  const members = [...drupal.nodes.values()].filter((n) => n.translations.en?.status).map((n) => ({ uuid: n.id, lead_file_uuid: n.media ? mediaFile(n.media) : null, lead_media_sha256: n.media ? fileSha(mediaFile(n.media)) : null }));
  const engine = { selected: async (id) => readSelection(site, id), snapshotView: (id, snap) => loadSnapshotView(site, id, snap) };
  return scopedModule.mediaEvidence(engine, 'articles', proofs, { en: { members } });
}

async function measure(label, request) {
  let report = null;
  const started = performance.now();
  const result = await withTimings('bench.sync', () => syncSource(site, 'articles', { registry, publishedPages: NO_PUBLISHED, minFreeBytes: 0, hostLedger: ledger, ...request }), (r) => {
    report = r;
  });
  const wallMs = performance.now() - started;
  // Inclusive counters: take the outermost occurrence of each phase name.
  const outer = (name) => {
    const hits = report.phases.filter((p) => p.path.endsWith(`/${name}`));
    const top = hits.filter((p) => !hits.some((q) => q !== p && p.path.startsWith(`${q.path}/`)));
    return top.reduce((acc, p) => ({ requests: acc.requests + (p.counters['http.requests'] ?? 0), bytes: acc.bytes + (p.counters['http.bytes.down'] ?? 0), ms: acc.ms + p.totalMs }), { requests: 0, bytes: 0, ms: 0 });
  };
  if (!(result.status === 'selected' || result.status === 'unchanged')) throw new Error(`${label}: ${result.status} ${result.code} ${result.message}`);
  return {
    label,
    status: result.status,
    wallMs: Math.round(wallMs * 10) / 10,
    cpuMs: report.cpuMs.user + report.cpuMs.system,
    http: { total: report.totals['http.requests'] ?? 0, bytesDown: report.totals['http.bytes.down'] ?? 0, discovery: outer('discovery.list').requests, page: outer('read.page').requests, media: outer('read.media').requests },
    phaseMs: { discovery: Math.round(outer('discovery.list').ms), readPage: Math.round(outer('read.page').ms), readMedia: Math.round(outer('read.media').ms), render: Math.round(outer('engine.render').ms) },
    pages: { read: report.totals['pages.read'] ?? 0, retained: report.totals['pages.retained'] ?? 0 },
    media: { downloaded: report.totals['media.read'] ?? 0, reusedEvidence: report.totals['media.reused-evidence'] ?? 0 },
    scope: result.scope ? { mode: result.scope.mode, fallback: result.scope.fallback?.code ?? null, read: result.scope.read.length, retained: result.scope.retained.length } : null,
  };
}

const target = articles[2];
const nativeId = `${target.id}:en`;
const linked = articles[3]; // articles[4] links to it
const out = { repo: REPO, count: COUNT, pages: COUNT * 2 + 2, reps: REPS, latencyMs: LATENCY, node: process.version, startedAt: new Date().toISOString(), loadavg: os.loadavg(), cold: null, warmup: null, scenarios: {} };
out.cold = await measure('cold', {});
out.warmup = await measure('warmup', { scope: { kind: 'items', nativeIds: [nativeId] }, mediaEvidence: await evidenceFor(target) });

const scenarios = values.scenarios.split(',');
let n = 0;
for (const scenario of scenarios) {
  const samples = [];
  for (let rep = 0; rep < REPS; rep += 1) {
    n += 1;
    let who = target;
    if (scenario === 'title' || scenario === 'fallback') drupal.editArticle(target.id, 'en', { title: `Article 2 edit ${n}` });
    else if (scenario === 'image') drupal.editFile(target.file, { bytes: makePng(96, 96, (x, y) => [(x + n) % 256, (y * n) % 256, n % 256], 0) });
    else if (scenario === 'alias') {
      who = linked;
      drupal.editArticle(linked.id, 'en', { alias: `/articles/a-3-v${n}` });
    } else if (scenario !== 'unchanged') throw new Error(`unknown scenario ${scenario}`);
    if (scenario === 'fallback') {
      // An unrecorded baseline (every snapshot before W5): the Update reads every item (full path + evidence).
      const sel = await readSelection(site, 'articles');
      await rm(path.join(snapshotDir(site, 'articles', sel.snapshot), 'acquisition.json'), { force: true });
    }
    samples.push(await measure(`${scenario}#${rep + 1}`, { scope: { kind: 'items', nativeIds: [`${who.id}:en`] }, mediaEvidence: await evidenceFor(who) }));
  }
  const pick = (f) => samples.map(f);
  out.scenarios[scenario] = {
    samples,
    wallMs: { median: median(pick((s) => s.wallMs)), min: Math.min(...pick((s) => s.wallMs)), max: Math.max(...pick((s) => s.wallMs)) },
    httpTotal: { median: median(pick((s) => s.http.total)), min: Math.min(...pick((s) => s.http.total)), max: Math.max(...pick((s) => s.http.total)) },
    discovery: median(pick((s) => s.http.discovery)),
    page: median(pick((s) => s.http.page)),
    media: median(pick((s) => s.http.media)),
    bytesDown: median(pick((s) => s.http.bytesDown)),
  };
}
out.loadavgAfter = os.loadavg();
await writeFile(values.out, JSON.stringify(out, null, 2));
for (const [k, v] of Object.entries(out.scenarios)) console.log(`${k.padEnd(10)} wall ${v.wallMs.median} ms (${v.wallMs.min}–${v.wallMs.max})  http ${v.httpTotal.median} [discovery ${v.discovery}, page ${v.page}, media ${v.media}]  down ${v.bytesDown} B`);
console.log(`cold      wall ${out.cold.wallMs} ms  http ${out.cold.http.total}`);
await served.close();
await rm(work, { recursive: true, force: true });
process.exit(0);
