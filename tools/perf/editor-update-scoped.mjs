#!/usr/bin/env node
// W5 end-to-end benchmark: the integration "Update preview" command (accept →
// preview-ready) through the real worker, engine, publisher and a fresh
// foliwake-test-* bucket on the local SeaweedFS (127.0.0.1:8333), with the
// Drupal-like fixture connector and the fake freshness endpoint of
// test/drupal-editor/harness.js. TEST/BENCH-ONLY; nothing hosted is touched.
//
//   node tools/perf/editor-update-scoped.mjs --repo <tree> --out <file.json> [--articles 30] [--reps 5]
//
// Scenario per warm sample: a title edit of article A (a new revision), then
// Update preview of A. Reported: command wall time, and the time from accept
// to the sync-scope event (after tree) / to "freshness-after-sync" (both).
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { repo: { type: 'string' }, out: { type: 'string' }, articles: { type: 'string', default: '30' }, reps: { type: 'string', default: '5' } } });
const REPO = path.resolve(values.repo);
process.env.FOLIWAKE_LEDGER_DIR ??= await mkdtemp(path.join(os.tmpdir(), 'foliwake-bench-ledger-'));
const { A, createHarness, sha } = await import(pathToFileURL(path.join(REPO, 'test/drupal-editor/harness.js')).href);
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

const h = await createHarness({ scoped: true });
try {
  // More articles, each with its own image file entity (two distinct byte contents).
  for (let i = 0; i < Number(values.articles); i += 1) {
    const uuid = `dddddddd-0000-4000-8000-${String(100 + i).padStart(12, '0')}`;
    const bytes = i % 2 ? 'other.jpg' : 'road.jpg';
    h.drupal.set(uuid, { uuid, nid: 100 + i, vid: 1, changed: 1000, format: 'basic_html', alias: `/articles/extra-${i}`, title: `Extra ${i}`, body: `Extra body ${i}.`, linkTo: null, image: { file: `f0000000-0000-4000-8000-${String(1000 + i).padStart(12, '0')}`, bytes, alt: `Extra ${i}`, sha256: bytes === 'road.jpg' ? h.roadSha : h.otherSha }, draft: false, eligible: true });
  }
  await h.writeConnector();
  const at = (cmd, stage) => {
    const e = cmd.events.find((x) => x.stage === stage);
    return e ? Date.parse(e.at) - Date.parse(cmd.createdAt) : null;
  };
  const coldStart = performance.now();
  const cold = await h.update([A]);
  const coldMs = performance.now() - coldStart;
  if (cold.state !== 'preview-ready') throw new Error(JSON.stringify(cold.error));
  const samples = [];
  for (let rep = 0; rep < Number(values.reps); rep += 1) {
    await h.save(A.uuid, { title: `Article A edit ${rep}` });
    const t0 = performance.now();
    const cmd = await h.update([A]);
    const wallMs = performance.now() - t0;
    if (cmd.state !== 'preview-ready') throw new Error(JSON.stringify(cmd.error));
    samples.push({ wallMs: Math.round(wallMs), commandMs: Date.parse(cmd.updatedAt) - Date.parse(cmd.createdAt), toAfterSyncMs: at(cmd, 'freshness-after-sync'), toPreviewMs: at(cmd, 'preview'), sync: cmd.sync ?? null });
  }
  const pick = (f) => samples.map(f);
  const out = {
    repo: REPO,
    articles: Number(values.articles) + 2,
    reps: samples.length,
    node: process.version,
    loadavg: os.loadavg(),
    cold: { wallMs: Math.round(coldMs) },
    samples,
    commandMs: { median: median(pick((s) => s.commandMs)), min: Math.min(...pick((s) => s.commandMs)), max: Math.max(...pick((s) => s.commandMs)) },
    toAfterSyncMs: { median: median(pick((s) => s.toAfterSyncMs)), min: Math.min(...pick((s) => s.toAfterSyncMs)), max: Math.max(...pick((s) => s.toAfterSyncMs)) },
    syncToPreviewMs: { median: median(pick((s) => s.toPreviewMs - s.toAfterSyncMs)) },
  };
  void sha;
  await writeFile(values.out, JSON.stringify(out, null, 2));
  console.log(`update-preview command ${out.commandMs.median} ms (${out.commandMs.min}–${out.commandMs.max}); accept→after-sync ${out.toAfterSyncMs.median} ms (${out.toAfterSyncMs.min}–${out.toAfterSyncMs.max}); cold ${out.cold.wallMs} ms`);
} finally {
  await h.close();
}
process.exit(0);
