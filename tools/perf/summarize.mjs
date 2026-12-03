#!/usr/bin/env node
// Summarizes <work>/results.json of tools/perf/drupal-baseline.mjs as
// Markdown: per scenario step, the median and the min–max spread of the
// process wall time, the engine's total and every phase, with request
// counts, transferred bytes and reuse counters (medians). Setup steps are
// listed separately. Every number printed is MEASURED (no estimate here).
//
//   node tools/perf/summarize.mjs <work>/results.json [--max-depth 4]
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { 'max-depth': { type: 'string', default: '4' } } });
const { environment, runs } = JSON.parse(await readFile(positionals[0], 'utf8'));
const MAX_DEPTH = Number(values['max-depth']);

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const fmt = (ms) => (ms >= 100 ? String(Math.round(ms)) : ms.toFixed(1));
const spread = (xs) => (xs.length > 1 ? `${fmt(Math.min(...xs))}–${fmt(Math.max(...xs))}` : '—');
const kb = (bytes) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MiB` : `${(bytes / 1024).toFixed(1)} KiB`);

const COUNTER_ORDER = ['http.requests', 'http.bytes.down', 'store.requests', 'store.bytes.down', 'store.bytes.up', 'upload.created', 'upload.reused', 'upload.reused.bytes', 'media.read', 'media.variants.encoded', 'pages.read', 'pages.prepared', 'pages.from-live', 'cache.purges', 'snapshot.reused', 'snapshot.created'];
function counterText(counters) {
  const parts = [];
  for (const key of COUNTER_ORDER) {
    if (counters[key] === undefined || counters[key] === 0) continue;
    const v = counters[key];
    parts.push(`${key.replace(/^store\.|^http\./, (m) => m)}=${/bytes/.test(key) ? kb(v) : Math.round(v)}`);
  }
  return parts.join(', ');
}

const groups = new Map();
for (const run of runs) {
  if (!run.report) continue;
  const key = `${run.scenario} / ${run.step}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(run);
}

const out = [];
out.push(`Environment: ${environment.os}, ${environment.cpu}, ${environment.memoryGiB} GiB, Node ${environment.node}; settle delay ${environment.settleDelayMs} ms; ${environment.reps} repetition(s).`);
out.push(`Load average (1/5/15 min) at start ${environment.loadAtStart.map((l) => l.toFixed(1)).join(' / ')}, at end ${environment.loadAtEnd.map((l) => l.toFixed(1)).join(' / ')}.`);
out.push('');
out.push('### Overview (MEASURED; median, min–max over the repetitions)');
out.push('');
out.push('| scenario / step | n | process wall ms | engine total ms | cpu user ms | HTTP to source | store requests | store ↓ / ↑ | uploads created / reused | variants encoded | 1-min load |');
out.push('|---|---|---|---|---|---|---|---|---|---|---|');
for (const [key, list] of groups) {
  const wall = list.map((r) => r.wallMs);
  const total = list.map((r) => r.report.totalMs);
  const cpu = list.map((r) => r.report.cpuMs.user);
  const t = (name) => median(list.map((r) => r.report.totals[name] ?? 0));
  const http = t('http.requests') ? `${t('http.requests')} req, ${kb(t('http.bytes.down'))}` : '—';
  const load = list.map((r) => r.loadBefore);
  out.push(`| ${key} | ${list.length} | ${fmt(median(wall))} (${spread(wall)}) | ${fmt(median(total))} (${spread(total)}) | ${fmt(median(cpu))} | ${http} | ${t('store.requests')} | ${kb(t('store.bytes.down'))} / ${kb(t('store.bytes.up'))} | ${t('upload.created')} / ${t('upload.reused')} | ${t('media.variants.encoded')} | ${fmt(Math.min(...load))}–${fmt(Math.max(...load))} |`);
}

for (const [key, list] of groups) {
  if (key.startsWith('setup')) continue;
  out.push('');
  out.push(`### ${key} (MEASURED, n=${list.length})`);
  out.push('');
  out.push('| phase | median ms | min–max ms | × per run | counters (median) |');
  out.push('|---|---|---|---|---|');
  const paths = [];
  for (const run of list) for (const p of run.report.phases) if (!paths.includes(p.path)) paths.push(p.path);
  for (const path of paths) {
    const depth = path.split('/').length - 1;
    if (depth > MAX_DEPTH) continue;
    const found = list.map((r) => r.report.phases.find((p) => p.path === path)).filter(Boolean);
    const ms = found.map((p) => p.totalMs);
    const counters = {};
    for (const name of new Set(found.flatMap((p) => Object.keys(p.counters)))) counters[name] = median(found.map((p) => p.counters[name] ?? 0));
    const label = `${'&nbsp;&nbsp;'.repeat(depth)}${path.split('/').at(-1)}`;
    out.push(`| ${label} | ${fmt(median(ms))} | ${spread(ms)} | ${median(found.map((p) => p.count))}${found.length < list.length ? ` (in ${found.length}/${list.length})` : ''} | ${counterText(counters)} |`);
  }
  // Derived: the wait inside cache.settle (settle delay) = settle − final purge.
  const settle = list.map((r) => {
    const s = r.report.phases.find((p) => p.path.endsWith('/cache.settle'));
    const f = r.report.phases.find((p) => p.path.endsWith('/cache.settle/cache.purge.final'));
    return s ? s.totalMs - (f?.totalMs ?? 0) : null;
  }).filter((v) => v !== null);
  if (settle.length) out.push(`| *derived: settle wait (cache.settle − final purge)* | ${fmt(median(settle))} | ${spread(settle)} | | |`);
}
console.log(out.join('\n'));
