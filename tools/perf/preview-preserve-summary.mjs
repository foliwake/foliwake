#!/usr/bin/env node
// Summarizes <work>/results.json files of tools/perf/preview-preserve.mjs as Markdown:
// per scenario step the median and range (min–max) of wall time, the pre-publisher
// interval (call → publisher operation created), requested→prepared and
// prepared→committed from the publisher's own history; storage requests by operation
// as the counting proxy saw them, bytes, repeated accesses to the same key and keys
// written then read back; every raw run of the title-change case; and the phase table
// of its Update. All numbers are MEASURED on the stated setup (the proxy's injected
// latency, when any, is SIMULATED and labelled). No percentile beyond the median.
//
//   node tools/perf/preview-preserve-summary.mjs <results.json> [<results.json> …]
import { readFile } from 'node:fs/promises';

const median = (xs) => {
  const s = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  if (s.length === 0) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const fmt = (ms) => (ms === null || ms === undefined ? '—' : ms >= 100 ? String(Math.round(ms)) : ms.toFixed(1));
const range = (xs) => {
  const s = xs.filter((x) => typeof x === 'number');
  return s.length > 1 ? `${fmt(Math.min(...s))}–${fmt(Math.max(...s))}` : '—';
};
const kb = (bytes) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MiB` : `${(bytes / 1024).toFixed(1)} KiB`);
const at = (r, state) => r.history?.find((h) => h.state === state)?.ms ?? null;
const between = (r, a, b) => (at(r, a) !== null && at(r, b) !== null ? at(r, b) - at(r, a) : null);
const ops = (byOp) => ['GET', 'HEAD', 'PUT', 'COPY'].map((op) => `${op} ${Math.round(byOp[op] ?? 0)}`).join(' / ');
const medOps = (list) => {
  const out = {};
  for (const op of ['GET', 'HEAD', 'PUT', 'COPY']) out[op] = median(list.map((r) => r.storage?.byOp?.[op] ?? 0));
  return out;
};

const out = [];
for (const file of process.argv.slice(2)) {
  const { environment: env, checks, runs } = JSON.parse(await readFile(file, 'utf8'));
  out.push(`## ${env.label} — engine \`${env.engine}\``, '');
  out.push(`- ${env.fixtures ?? 'fixtures'}`, `- Storage: ${env.store}; latency: **${env.latency ?? 'none injected'}**; bucket \`${env.bucket}\``, `- ${env.os}, ${env.cpu}, Node ${env.node}; started ${env.date}; 1-min load ${env.loadAtStart.map((l) => l.toFixed(1)).join('/')} → ${env.loadAtEnd.map((l) => l.toFixed(1)).join('/')} (shared machine)`, '');
  const groups = new Map();
  for (const r of runs) {
    if (r.scenario === 'setup') continue;
    const key = `${r.scenario} / ${r.step}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  out.push('| scenario / step | n | wall ms median (range) | pre-publisher ms | requested→prepared ms | prepared→committed ms | storage requests | GET / HEAD / PUT / COPY | ↓ / ↑ | repeated (op,key) | keys PUT then GET |', '|---|---|---|---|---|---|---|---|---|---|---|');
  for (const [key, list] of groups) {
    const req = median(list.map((r) => r.storage?.requests ?? 0));
    out.push(`| ${key} | ${list.length} | ${fmt(median(list.map((r) => r.wallMs)))} (${range(list.map((r) => r.wallMs))}) | ${fmt(median(list.map((r) => r.prePublisherMs)))} (${range(list.map((r) => r.prePublisherMs))}) | ${fmt(median(list.map((r) => between(r, 'requested', 'prepared'))))} | ${fmt(median(list.map((r) => between(r, 'prepared', 'committed'))))} | ${req} | ${ops(medOps(list))} | ${kb(median(list.map((r) => r.storage?.down ?? 0)))} / ${kb(median(list.map((r) => r.storage?.up ?? 0)))} | ${median(list.map((r) => r.storage?.repeated ?? 0))} | ${median(list.map((r) => r.storage?.putThenGet ?? 0))} |`);
  }
  const title = runs.filter((r) => r.scenario === 's2-title');
  if (title.length) {
    out.push('', `### ${env.label}: every raw run of S2 (one title change; rep 1 = cold: the first title Update after setup)`, '', '| rep | step | wall ms | pre-publisher ms | requested→prepared ms | prepared→committed ms | requests | GET / HEAD / PUT / COPY | ↓ / ↑ | 1-min load |', '|---|---|---|---|---|---|---|---|---|---|');
    for (const r of title) out.push(`| ${r.rep}${r.rep === 1 ? ' (cold)' : ''} | ${r.step} | ${r.wallMs} | ${fmt(r.prePublisherMs)} | ${fmt(between(r, 'requested', 'prepared'))} | ${fmt(between(r, 'prepared', 'committed'))} | ${r.storage?.requests ?? '—'} | ${r.storage ? ops(r.storage.byOp) : '—'} | ${r.storage ? `${kb(r.storage.down)} / ${kb(r.storage.up)}` : '—'} | ${r.loadBefore.toFixed(1)} |`);
    const updates = title.filter((r) => r.step === 'update-preview' && r.report);
    if (updates.length) {
      out.push('', `### ${env.label}: S2 Update preview — phases (median of ${updates.length}; engine counters)`, '', '| phase | ms median (range) | store requests | repeated (op,key) |', '|---|---|---|---|');
      const paths = [];
      for (const r of updates) for (const p of r.report.phases) if (!paths.includes(p.path)) paths.push(p.path);
      for (const p of paths) {
        const depth = p.split('/').length - 1;
        if (depth > 3) continue;
        const found = updates.map((r) => r.report.phases.find((x) => x.path === p)).filter(Boolean);
        const c = (name) => median(found.map((x) => x.counters[name] ?? 0));
        out.push(`| ${'&nbsp;&nbsp;'.repeat(depth)}${p.split('/').at(-1)} | ${fmt(median(found.map((x) => x.totalMs)))} (${range(found.map((x) => x.totalMs))}) | ${c('store.requests') || ''} | ${c('store.repeat') || ''} |`);
      }
    }
  }
  out.push('', `### ${env.label}: storage requests by key class (median over S2 Update preview runs)`, '');
  const s2u = title.filter((r) => r.step === 'update-preview' && r.storage);
  const classes = [...new Set(s2u.flatMap((r) => Object.keys(r.storage.byClass)))].sort();
  out.push('| key class | GET | HEAD | PUT | COPY |', '|---|---|---|---|---|');
  for (const cls of classes) out.push(`| ${cls} | ${['GET', 'HEAD', 'PUT', 'COPY'].map((op) => median(s2u.map((r) => r.storage.byClass[cls]?.[op] ?? 0))).join(' | ')} |`);
  out.push('', `### ${env.label}: correctness check after each Update`, '', '| scenario | rep | preview before → after | watched pages outside the updated source | kept identical | missing | changed | live changed by the publication |', '|---|---|---|---|---|---|---|---|');
  for (const c of checks) out.push(`| ${c.scenario ?? ''} | ${c.rep} | ${c.previewBefore} → ${c.previewAfter} | ${c.outsideDrupal} | ${c.kept} | ${c.missing.join(' ') || '—'} | ${(c.changedOutside ?? []).join(' ') || '—'} | ${(c.liveChanged ?? []).join(' ') || '—'} |`);
  out.push('');
}
console.log(out.join('\n'));
