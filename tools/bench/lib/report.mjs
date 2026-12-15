// `report`: results.json (analysis.mjs) and a short report.md for people.
import { readFile } from 'node:fs/promises';

import { analyse } from './analysis.mjs';
import { writeJsonAtomic, writeTextAtomic } from './atomic.mjs';
import { checkpoints } from './checkpoint.mjs';
import { openContext, readPlan, runDirOf } from './context.mjs';
import { updateManifest } from './manifest.mjs';
import { withRunLock } from './run-lock.mjs';
import { readLines } from './series.mjs';
import { measurementId, measurementLine } from './summary-set.mjs';

const ms = (value) => (value === null || value === undefined ? '–' : `${Math.round(value)}`);
const mib = (bytes) => `${((bytes ?? 0) / 2 ** 20).toFixed(1)} MiB`;

function table(header, rows) {
  const line = (cells) => `| ${cells.join(' | ')} |`;
  return [line(header), line(header.map(() => '---')), ...rows.map(line)].join('\n');
}

const section = (title, ...parts) => `## ${title}\n\n${parts.join('\n\n')}`;

function achievedLines(a) {
  if (!a) return ['Achieved: not recorded yet (the build has not finished).'];
  return [
    `Achieved: depth ${a.depth}, ${a.pagesInHead} pages in the head, ${a.mediaEver} media keys ever on the chain,`,
    `${a.storeObjects} store objects (${mib(a.storeBytes)}), no-ops ${a.noOps}.`,
    `Releases by kind: ${JSON.stringify(a.releasesByKind)}.`,
  ];
}

function headerSection(results, manifest) {
  return [
    `# Bench run ${results.run}`,
    '',
    `Profile \`${results.profile}\`, image \`${manifest.image.id}\` (engine ${manifest.engineCommit ?? 'unknown'}),`,
    `store ${manifest.store.variant}, seed \`${manifest.seed}\`,`,
    `host ${manifest.host.cpu.model} x${manifest.host.cpu.count}.`,
    '',
    ...achievedLines(results.achieved),
    '',
    measurementLine(results.measurement),
  ].join('\n');
}

function kindRows(byKind) {
  return Object.entries(byKind).map(([kind, v]) => [
    kind,
    v.mainServerMs.n,
    ms(v.mainServerMs.p50),
    ms(v.mainServerMs.max),
    ms(v.totalMs.p50),
  ]);
}

function stepRows(steps) {
  return Object.entries(steps).map(([name, v]) => [
    name,
    v.serverMs.n,
    ms(v.serverMs.p50),
    ms(v.serverMs.max),
    ms(v.acceptToTraceStartMs.p50),
    ms(v.storeRequests.p50),
    v.incompleteTraces,
    v.missingTraces,
  ]);
}

function buildSection(build) {
  const note = [
    'Main step: the step that moves live (publish, unpublish, rollback, code release), or the preview of a',
    'preview-only operation. Server time: the operation row, accepted to finished. Accept to trace start: the',
    "operation root's start minus acceptance (the root starts before the executor's claim, so this is not the",
    "queue delay). Store requests: the root span's counter (the SQLite store reports none).",
    'Checkpoint-adjacent samples are left out.',
  ].join('\n');
  const kinds = table(['kind', 'n', 'main p50 ms', 'main max ms', 'whole operation p50 ms'], kindRows(build.byKind));
  const header = [
    'step',
    'n',
    'server p50 ms',
    'server max ms',
    'accept to trace start p50 ms',
    'store requests p50',
    'traces at the span cap',
    'traces without root',
  ];
  return section('Build', note, kinds, table(header, stepRows(build.steps)));
}

function curveSection(build) {
  const rows = [];
  for (const [kind, bins] of Object.entries(build.curve)) {
    for (const [bin, v] of Object.entries(bins)) rows.push([kind, bin, v.n, ms(v.p50), ms(v.max)]);
  }
  const { first, last } = build.publishPhases;
  const names = Object.keys(last)
    .sort((a, b) => (last[b] ?? 0) - (last[a] ?? 0))
    .slice(0, 8);
  const phases = table(
    ['phase', 'first fifth', 'last fifth'],
    names.map((name) => [name, ms(first[name]), ms(last[name])]),
  );
  const curveTable = table(['kind', 'depth', 'n', 'main p50 ms', 'main max ms'], rows);
  return section('Time against depth (exploratory: the mixed build)', curveTable, 'Publish phases, median ms:', phases);
}

function probeRow(A, depth) {
  const checks = A.checks[depth];
  const main = A.mainServerMs[depth] ?? {};
  return [
    depth,
    checks.n,
    ms(main.p50),
    ms(main.max),
    ms(A.mainClientMs[depth]?.p50),
    ms(A.acceptToTraceStartMs[depth]?.p50),
    ms(A.steps.sync[depth]?.p50),
    ms(A.steps.preview[depth]?.p50),
    ms(A.totalMs[depth]?.p50),
    checks.wrong,
    checks.unverified,
  ];
}

function probePhaseTable(phases) {
  const depths = Object.keys(phases);
  const last = phases[depths.at(-1)] ?? {};
  const names = Object.keys(last)
    .sort((a, b) => last[b] - last[a])
    .slice(0, 8);
  const rows = names.map((name) => [name, ...depths.map((depth) => ms(phases[depth][name]))]);
  return table(['publish phase (median ms)', ...depths.map((depth) => `depth ${depth}`)], rows);
}

function sectionA(A) {
  const header = ['depth', 'probes', 'publish p50 ms', 'publish max ms', 'client p50 ms', 'accept to trace p50 ms'];
  header.push('sync p50 ms', 'preview p50 ms', 'whole p50 ms', 'wrong', 'unverified');
  const rows = Object.keys(A.checks).map((depth) => probeRow(A, depth));
  const note = 'Latency from probes checked right only. Unverified: probes recorded before checks existed.';
  const title = 'A. The same 10-page publish against depth (restored checkpoints, interleaved)';
  return section(title, note, table(header, rows), probePhaseTable(A.phases));
}

function sectionC(C) {
  const rows = Object.entries(C).map(([key, v]) => [key, v.n, ms(v.p50), ms(v.max), v.wrong, v.unverified]);
  const header = ['key', 'n', 'ttfb p50 ms', 'ttfb max ms', 'wrong answers', 'unverified'];
  return section('C. Delivery, cold (a process restart before each request)', table(header, rows));
}

function sectionD(D) {
  const warmUp = D.warmUp ? [['(warm-up, untimed)', D.warmUp.n, '–', '–', '–', D.warmUp.wrong]] : [];
  const keys = Object.entries(D.warm).map(([key, v]) => [key, v.n, ms(v.p50), ms(v.p95), ms(v.p99), v.wrong]);
  const warm = [...warmUp, ...keys];
  const loop = D.concurrency.map((v) => [
    v.clients,
    v.total,
    Math.round(v.throughput),
    ms(v.ttfbMs.p50),
    ms(v.ttfbMs.p95),
    ms(v.ttfbMs.p99),
    v.errors,
    v.wrong,
  ]);
  const bursts = Object.entries(D.bursts).map(([name, v]) => [
    name,
    v.requests,
    ms(v.wallMs),
    ms(v.ttfbMs.p50),
    ms(v.ttfbMs.max),
    v.errors,
    v.wrong,
  ]);
  const open = D.openLoop
    ? [
        [
          D.openLoop.rate,
          D.openLoop.total,
          ms(D.openLoop.ttfbMs.p50),
          ms(D.openLoop.ttfbMs.p99),
          D.openLoop.errors,
          D.openLoop.wrong,
        ],
      ]
    : [];
  return section(
    'D. Delivery, warm',
    table(['key', 'n', 'p50 ms', 'p95 ms', 'p99 ms', 'wrong'], warm),
    table(['clients', 'requests', 'req/s', 'p50 ms', 'p95 ms', 'p99 ms', 'errors', 'wrong'], loop),
    table(['open loop req/s', 'requests', 'p50 ms', 'p99 ms', 'errors', 'wrong'], open),
    table(['burst (cold process)', 'requests', 'wall ms', 'ttfb p50 ms', 'ttfb max ms', 'errors', 'wrong'], bursts),
  );
}

function sectionE(E) {
  const rows = [];
  for (const [key, depths] of Object.entries(E)) {
    for (const [depth, v] of Object.entries(depths)) {
      rows.push([key, depth, v.ttfbMs.n, ms(v.ttfbMs.p50), ms(v.ttfbMs.max), ms(v.containerMemoryMiB.p50), v.wrong]);
    }
  }
  const header = ['key', 'depth', 'n', 'ttfb p50 ms', 'ttfb max ms', 'container memory p50 MiB', 'wrong'];
  return section("E. Docker's cold walk against depth (no release limit: a cost, never a 503)", table(header, rows));
}

function flagsSection(flags) {
  const lines = flags.slice(0, 20).map((flag) => `- ${JSON.stringify(flag)}`);
  return section('Flags', flags.length ? lines.join('\n') : 'None.');
}

function limitsSection(limits) {
  return section('Limits of this baseline', limits.map((limit) => `- ${limit}`).join('\n'));
}

function statusSection(s) {
  const failures = s.failures ?? {};
  const cells = Object.entries(failures).map(([cell, count]) => `- ${cell}: ${count} wrong answer(s)`);
  const line = { passed: 'Scenarios: passed.', failed: 'Scenarios: FAILED.', unverified: 'Scenarios: unverified.' };
  const note = s.status === 'unverified' ? 'These samples were recorded before answers were checked.' : '';
  return section('Result', [line[s.status], ...cells, note].filter(Boolean).join('\n'));
}

/** The report's Markdown for `results` (pure: used by `report` and by tests). */
export function renderReport(results, manifest) {
  const sections = [headerSection(results, manifest), buildSection(results.build), curveSection(results.build)];
  const s = results.scenarios;
  if (s) sections.push(statusSection(s), sectionA(s.A), sectionC(s.C), sectionD(s.D), sectionE(s.E));
  sections.push(flagsSection(results.build.flags), limitsSection(results.limits));
  return `${sections.join('\n\n')}\n`;
}

/** The raw samples of the last completed measurement and its ID, or nulls when nothing was measured. */
async function lastMeasurement(files) {
  const bytes = await readFile(files.measure).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  return bytes ? { id: measurementId(bytes), samples: JSON.parse(bytes) } : { id: null, samples: null };
}

/** run.json's part of a measurement: its ID, the cache state of each scenario, the depths, the failures. */
async function recordScenarios(ctx, { id, samples }) {
  if (!samples) return ctx.manifest;
  const { cacheState, depthsMeasured: depths, failures } = samples;
  return updateManifest(ctx.run.dir, (manifest) => {
    manifest.scenarios = { ...manifest.scenarios, measurement: id, cacheState, depths, failures };
  });
}

/**
 * Publishes the summaries of the last completed measurement, passed or failed: run.json, results.json and
 * report.md, each naming the measurement (summary-set.mjs), so a kill between the writes leaves a set that
 * `export` refuses and `report` repairs. The caller holds the run's lock. Returns the report's path.
 */
export async function publishSummaries(ctx) {
  const measurement = await lastMeasurement(ctx.files);
  const manifest = await recordScenarios(ctx, measurement);
  const results = analyse({
    manifest,
    plan: await readPlan(ctx),
    measured: measurement.samples,
    measurement: measurement.id,
    checkpoints: await checkpoints(ctx.run),
    series: await readLines(ctx.files.series),
    phases: await readLines(ctx.files.phases),
  });
  await writeJsonAtomic(ctx.files.results, results);
  await writeTextAtomic(ctx.files.report, renderReport(results, manifest));
  return ctx.files.report;
}

/** `report`: generates the summaries again from the files of the run; returns the report's path. */
export function writeReport(id) {
  return withRunLock(runDirOf(id), 'report', async () => {
    return publishSummaries(await openContext(id, { online: false }));
  });
}
