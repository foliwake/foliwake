#!/usr/bin/env node
// Selected-pages preview on a local engine (fast preview, E2): a site with N lesson pages pushed into its
// `cli-push` source on the local store, one full preview, then previews of ONE changed page, timed through
// the same engine path as `channels.preview` (runtime.runContent, with the phase report of `--timings`)
// and as whole core operations (submit → commit).
//
//   pnpm build && node bench/preview-pages-measure.js [--pages 230] [--samples 10] [--latency 60] [--live] [--json]
//
// --live: every page is published first, so the preview follows live (its pages are copies of live).
//
// --latency: every store request goes through a local proxy that waits this many ms first (the dev
// server's R2-like store answers in ≈ 55–70 ms, the local store in ≈ 1 ms). Needs `pnpm store:up`;
// writes only a temp folder and a foliwake-test-* bucket, both removed.
import { performance } from 'node:perf_hooks';

import { withTimings } from '../dist/observability/timings.js';
import { latencyProxy } from '../test/core/latency-proxy.js';
import { pagesSite } from '../test/core/pages-site.js';
import { localStoreConfig } from '../test/store/helpers.js';

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? Number(args[args.indexOf(name) + 1]) : fallback);
const PAGES = option('--pages', 230);
const SAMPLES = option('--samples', 10);
const LATENCY = option('--latency', 60);
const EDITED = 7;
const LIVE = args.includes('--live');

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
  const r = Math.round;
  return { n: sorted.length, min: r(sorted[0]), p50: r(at(0.5)), p95: r(at(0.95)), max: r(sorted.at(-1)) };
}

async function measure(s, out) {
  const id = `p${String(EDITED).padStart(3, '0')}`;
  let t = performance.now();
  const full = s.ok(await s.wait(await s.core.channels.preview({ site: s.site, pages: null, expect: { preview: null } })), 'full preview');
  out.fullPreviewMs = Math.round(performance.now() - t);
  let preview = full.result.siteRelease;
  if (LIVE) {
    // Every page published: the preview follows live (the dev server's lessons site).
    const ids = Array.from({ length: PAGES }, (_, i) => `p${String(i).padStart(3, '0')}`);
    s.ok(await s.wait(await s.core.channels.publish({ site: s.site, pages: ids, expect: { preview } })), 'publish all');
    preview = await s.preview();
  }
  const engine = [];
  const operation = [];
  let report = null;
  for (let sample = 0; sample < SAMPLES; sample += 1) {
    await s.push({ [EDITED]: sample + 1 }); // the page changed upstream, then previewed alone
    t = performance.now();
    if (sample % 2 === 0) {
      await withTimings('preview', () => s.runtime.runContent(s.site, { kind: 'preview', pages: [id], requestedBy: 'bench', wait: true }), (r) => {
        report = r;
      });
      engine.push(performance.now() - t);
      preview = await s.preview();
    } else {
      const op = s.ok(await s.wait(await s.core.channels.preview({ site: s.site, pages: [id], expect: { preview } })), 'one-page preview');
      operation.push(performance.now() - t);
      preview = op.result.siteRelease;
    }
  }
  out.onePageEngineMs = stats(engine);
  out.onePageOperationMs = stats(operation);
  out.phases = report.phases.filter((p) => p.path.split('/').length <= 3).map((p) => ({ path: p.path, ms: p.totalMs, requests: p.counters['store.requests'] }));
  out.requests = report.totals['store.requests'];
  out.keptVerified = report.totals['preview.kept.verified'] ?? 0;
  out.keptTrusted = report.totals['preview.kept.trusted'] ?? 0;
  out.fromLive = report.totals['pages.from-live'] ?? 0;
  out.baseTrusted = report.totals['preview.base.trusted'] ?? 0;
}

async function main() {
  const upstream = localStoreConfig();
  const proxy = LATENCY > 0 ? await latencyProxy(upstream.endpoint, LATENCY) : null;
  const out = { pages: PAGES, samples: SAMPLES, latencyMs: LATENCY, node: process.version, date: new Date().toISOString() };
  const s = await pagesSite({ count: PAGES, store: proxy ? { ...upstream, endpoint: proxy.endpoint } : upstream, site: 'bench' });
  try {
    await measure(s, out);
  } finally {
    await s.close();
    await proxy?.close();
  }
  if (args.includes('--json')) return console.log(JSON.stringify(out));
  console.log(`pages=${out.pages} samples=${out.samples} latency=${out.latencyMs} ms; full preview ${out.fullPreviewMs} ms`);
  console.log(`one page, engine path (runContent): ${JSON.stringify(out.onePageEngineMs)}`);
  console.log(`one page, core operation channels.preview: ${JSON.stringify(out.onePageOperationMs)}`);
  console.log(`store requests ${out.requests}; kept objects verified ${out.keptVerified}, kept pages trusted ${out.keptTrusted}; pages from live ${out.fromLive}, base objects trusted ${out.baseTrusted}`);
  for (const p of out.phases) console.log(`  ${p.path.padEnd(56)} ${String(p.ms).padStart(9)} ms${p.requests !== undefined ? `  req=${p.requests}` : ''}`);
}

await main();
