#!/usr/bin/env node
// Summarises tools/perf/speed-bench.mjs results (speed work package W0) as Markdown.
//
//   node tools/perf/speed-summary.mjs <label>=<results.json> [<label>=<results.json> …] > summary.md
//   node tools/perf/speed-summary.mjs --compare <campaign dir> <label>=<subdir> … > compare.md
//        (principal comparison: the title scenario's warm samples, per configuration and engine;
//        <campaign dir>/<subdir>/<config>/results.json as tools/perf written by a campaign)
//
// Per (run, scenario, step): n, wall time median (min–max) and the phase split, each median:
//   queue    report.queuedMs + queue.wait (admin preview)
//   sync     sync + freshness.before/after + binding.snapshot (integration), sync (admin)
//   setup    everything before the publisher operation exists: preview-pin.read, content.open,
//            content.guards, publisher.open (+ review.live-verdict / review.gate of a publication)
//            — of which `probe` = store.capabilities and `binding` = store.binding(+.recheck)
//   prepare  publisher.preview / publisher.publish minus the commit steps
//   commit   provenance + recheck-reviewed + cas + commit
//   final    cache.settle (admin publish), refresh.settle (integration publish), target.finish
//            (integration preview): final cache acknowledgement / review-target completion
// Counters (median): physical store requests (proxy log), logical requests, 429 answers, retries,
// backoff ms, bytes down/up, CPU ms (process user+system during the operation; overlapping work in
// the same process is included). Every sample of the principal scenario (title) is listed. No p95.
import { readFile } from 'node:fs/promises';

const inputs = process.argv.slice(2).map((arg) => {
  const i = arg.indexOf('=');
  return { label: arg.slice(0, i), file: arg.slice(i + 1) };
});
if (!inputs.length) {
  console.error('usage: speed-summary.mjs <label>=<results.json> …');
  process.exit(2);
}

const median = (xs) => {
  const v = xs.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const range = (xs) => {
  const v = xs.filter((x) => typeof x === 'number' && Number.isFinite(x));
  return v.length ? [Math.min(...v), Math.max(...v)] : null;
};
const fmt = (n) => (n === null || n === undefined ? '—' : n >= 100 ? String(Math.round(n)) : String(Math.round(n * 10) / 10));
const mr = (xs) => {
  const m = median(xs);
  const r = range(xs);
  return m === null ? '—' : xs.length > 1 ? `${fmt(m)} (${fmt(r[0])}–${fmt(r[1])})` : fmt(m);
};
const kib = (n) => (n === null ? '—' : n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(2)} MiB` : `${(n / 1024).toFixed(1)} KiB`);

/** Sum of the shallowest phases named `name` (last path segment). */
function find(report, name) {
  if (!report) return null;
  const hits = report.phases.filter((p) => p.path.split('/').at(-1) === name);
  if (!hits.length) return 0;
  const depth = Math.min(...hits.map((p) => p.path.split('/').length));
  return hits.filter((p) => p.path.split('/').length === depth).reduce((s, p) => s + p.totalMs, 0);
}
const sum = (report, names) => (report ? names.reduce((s, n) => s + (find(report, n) ?? 0), 0) : null);

export function split(run) {
  const r = run.report;
  const op = r ? (find(r, 'publisher.preview') || find(r, 'publisher.publish')) : null;
  const commit = sum(r, ['provenance', 'recheck-reviewed', 'cas', 'commit']);
  return {
    wall: run.wallMs,
    engine: r?.totalMs ?? null,
    queue: r ? (r.queuedMs ?? 0) + (find(r, 'queue.wait') ?? 0) : null,
    sync: sum(r, ['sync', 'freshness.before', 'freshness.after', 'binding.snapshot']),
    setup: sum(r, ['preview-pin.read', 'content.open', 'content.guards', 'publisher.open', 'review.live-verdict', 'review.gate']),
    probe: sum(r, ['store.capabilities']),
    binding: sum(r, ['store.binding', 'store.binding.recheck']),
    provenanceRead: sum(r, ['store.published-pages']),
    prepare: op === null ? null : Math.max(0, op - commit),
    commit,
    final: sum(r, ['cache.settle', 'refresh.settle', 'target.finish']),
    physical: run.storage?.requests ?? null,
    logical: r?.totals?.['store.logical'] ?? null,
    throttled: run.storage?.throttled ?? r?.totals?.['store.throttled'] ?? null,
    // Counters absent from a report with store counters are 0; a report without store.logical (older engine) has none.
    retries: r?.totals?.['store.logical'] !== undefined ? (r.totals['store.retries'] ?? 0) : null,
    backoff: r?.totals?.['store.logical'] !== undefined ? (r.totals['store.backoff-ms'] ?? 0) : null,
    down: run.storage?.down ?? null,
    up: run.storage?.up ?? null,
    cpu: r ? r.cpuMs.user + r.cpuMs.system : null,
  };
}

if (process.argv[2] === '--compare') {
  await compare(process.argv[3], process.argv.slice(4));
  process.exit(0);
}
const out = [];
for (const { label, file } of inputs) {
  const { environment: env, checks, runs } = JSON.parse(await readFile(file, 'utf8'));
  out.push(`## ${label} — ${env.path} path, engine \`${env.engine}\`${env.engineDirty ? ' (+uncommitted src changes)' : ''}`, '');
  out.push(`- ${env.fixtures}`);
  out.push(`- Storage: ${env.store}; latency: **${env.latency}**; throttling: **${env.throttle}**; bucket \`${env.bucket}\`${env.kept ? ' (kept)' : ' (deleted)'}`);
  out.push(`- Settle delay ${env.settleDelayMs} ms; cache: ${env.cache}; ${env.warm} warm samples for the title scenario, ${env.reps} for the others; capability cache reset before the cold sample: ${env.capabilityCacheReset ? 'yes' : 'no (engine has none)'}`);
  out.push(`- ${env.os}, ${env.cpu}, Node ${env.node}; ${env.date}; 1-min load ${env.loadAtStart?.map((x) => x.toFixed(1)).join('/')} → ${env.loadAtEnd?.map((x) => x.toFixed(1)).join('/')}`);
  const failedChecks = checks.filter((c) => (c.live ? !c.ok || !c.unpublishedStillOff : c.kept !== c.watched));
  out.push(`- Correctness checks: ${checks.length - failedChecks.length}/${checks.length} passed (unrelated Docs/Git preview pages identical after each update; a publication changed only the published article and its list; unpublished pages stayed off live)${failedChecks.length ? ` — FAILED: ${JSON.stringify(failedChecks).slice(0, 400)}` : ''}`);
  const failedRuns = runs.filter((r) => !['preview-ready', 'succeeded'].includes(r.state));
  if (failedRuns.length) out.push(`- **Operations not successful:** ${failedRuns.map((r) => `${r.scenario}#${r.rep} ${r.step}: ${r.state} ${r.code ?? ''}`).join('; ')}`);
  if (env.failure) out.push(`- **Run aborted:** ${env.failure.slice(0, 300)}`);
  out.push('');
  out.push('| scenario / step | n | wall ms | queue | sync | setup (probe / binding / provenance read) | prepare | commit | final ack | physical / logical req | 429 / retries / backoff ms | ↓ / ↑ | CPU ms |');
  out.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  const groups = new Map();
  for (const run of runs) {
    const warmKey = run.scenario === 'title' ? (run.cold ? ' (cold)' : ' (warm)') : '';
    const key = `${run.scenario}${warmKey} / ${run.step}${run.concurrent && run.storage ? ' (physical/bytes: both)' : ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(split(run));
  }
  for (const [key, xs] of groups) {
    const col = (k) => xs.map((x) => x[k]);
    out.push(`| ${key} | ${xs.length} | ${mr(col('wall'))} | ${fmt(median(col('queue')))} | ${fmt(median(col('sync')))} | ${fmt(median(col('setup')))} (${fmt(median(col('probe')))} / ${fmt(median(col('binding')))} / ${fmt(median(col('provenanceRead')))}) | ${fmt(median(col('prepare')))} | ${fmt(median(col('commit')))} | ${fmt(median(col('final')))} | ${fmt(median(col('physical')))} / ${fmt(median(col('logical')))} | ${fmt(median(col('throttled')))} / ${fmt(median(col('retries')))} / ${fmt(median(col('backoff')))} | ${kib(median(col('down')))} / ${kib(median(col('up')))} | ${fmt(median(col('cpu')))} |`);
  }
  out.push('', `### ${label}: every sample of the title scenario`, '');
  out.push('| rep | step | wall ms | engine ms | queue | sync | setup | probe | prepare | commit | final | physical req | 429 | load |');
  out.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const run of runs.filter((r) => r.scenario === 'title')) {
    const s = split(run);
    out.push(`| ${run.rep}${run.cold ? ' (cold)' : ''} | ${run.step} | ${s.wall} | ${fmt(s.engine)} | ${fmt(s.queue)} | ${fmt(s.sync)} | ${fmt(s.setup)} | ${fmt(s.probe)} | ${fmt(s.prepare)} | ${fmt(s.commit)} | ${fmt(s.final)} | ${s.physical ?? '—'} | ${s.throttled ?? '—'} | ${run.loadBefore?.toFixed(1) ?? '—'} |`);
  }
  out.push('');
}
console.log(out.join('\n'));

async function compare(dir, engines) {
  const configs = ['integration-rtt0', 'admin-rtt0', 'integration-rtt50', 'admin-rtt50', 'integration-rtt50-429', 'admin-rtt50-429'];
  const lines = ['| config | step | engine | n | wall ms median (range) | queue | sync | setup | probe | binding | prov. read | prepare | commit | final ack | physical / logical req | 429 / retries / backoff ms | CPU ms |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|'];
  for (const cfg of configs) {
    for (const step of cfg.startsWith('integration') ? ['update-preview', 'publish-reviewed'] : ['preview', 'publish']) {
      for (const spec of engines) {
        const [label, sub] = spec.split('=');
        let data;
        try {
          data = JSON.parse(await readFile(`${dir}/${sub}/${cfg}/results.json`, 'utf8'));
        } catch {
          continue;
        }
        const xs = data.runs.filter((r) => r.scenario === 'title' && !r.cold && r.step === step).map(split);
        const col = (k) => xs.map((x) => x[k]);
        const m = (k) => fmt(median(col(k)));
        lines.push(`| ${cfg} | ${step} | ${label} | ${xs.length} | ${mr(col('wall'))} | ${m('queue')} | ${m('sync')} | ${m('setup')} | ${m('probe')} | ${m('binding')} | ${m('provenanceRead')} | ${m('prepare')} | ${m('commit')} | ${m('final')} | ${m('physical')} / ${m('logical')} | ${m('throttled')} / ${m('retries')} / ${m('backoff')} | ${m('cpu')} |`);
      }
    }
  }
  console.log(lines.join('\n'));
}
