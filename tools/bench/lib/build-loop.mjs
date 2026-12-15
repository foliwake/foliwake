// `build`: the loop around build.mjs. One process at a time per run (the run lock); a clean
// stop (time limit, signal, pilot end) ends on a checkpoint, anything else leaves `running` set, so the next
// build restores the last checkpoint first.
import { mkdir } from 'node:fs/promises';

import { anomalyTracker } from './anomalies.mjs';
import {
  checkpointAt,
  estimateAt,
  liveReleases,
  recoverOffline,
  runOne,
  truncateToCheckpoint,
  writeState,
} from './build.mjs';
import { checkpoints, restoreCheckpoint } from './checkpoint.mjs';
import { openContext, runDirOf } from './context.mjs';
import { withRunLock } from './run-lock.mjs';
import { updateManifest } from './manifest.mjs';
import { folderAfter } from './plan-model.mjs';
import { progressLog } from './progress.mjs';
import { readLines } from './series.mjs';
import { traceCollector } from './traces.mjs';

const ADJACENT = 5;

/** The online context, once the installation is recovered and running. */
async function buildContext(id) {
  const ctx = await openContext(id);
  await mkdir(ctx.files.traces, { recursive: true, mode: 0o700 });
  ctx.anomalies = anomalyTracker();
  ctx.previewToken = (await ctx.core.call('sites.previewToken', { site: ctx.site })).token;
  const { jaegerPort } = ctx.run;
  ctx.traces = traceCollector({ jaegerPort, phasesFile: ctx.files.phases, tracesDir: ctx.files.traces });
  return ctx;
}

/** Recreates the in-memory state for plan index `start` from the plan and the (truncated) series. */
async function rebuildState(ctx, start) {
  const records = await readLines(ctx.files.series);
  ctx.liveOf = liveReleases(records);
  ctx.folder = folderAfter(ctx.plan.pages, ctx.plan.ops.slice(0, start));
  ctx.depthsTaken = new Set((await checkpoints(ctx.run)).filter((cp) => cp.keep).map((cp) => cp.depth));
  for (const record of records) if (record.type === 'op') ctx.anomalies.observe(record);
}

/** Why the build should stop before the next operation, or null. */
function stopReason(options, started, signal) {
  if (signal.stop) return `signal ${signal.stop}`;
  if (options.maxMinutes && Date.now() - started > options.maxMinutes * 60_000) return 'time limit';
  return null;
}

/** The achieved workload, from the final checkpoint's walk and the series. */
async function recordAchieved(ctx, manifest) {
  const records = (await readLines(ctx.files.series)).filter((record) => record.type === 'op');
  const kinds = {};
  for (const record of records) kinds[record.kind] = (kinds[record.kind] ?? 0) + 1;
  const walk = manifest.walk;
  const achieved = {
    depth: walk.live.depth,
    releasesByKind: walk.live.kinds,
    operationsByKind: kinds,
    noOps: records.filter((record) => record.movedLive && record.depthAfter === record.depthBefore).length,
    pagesInHead: walk.live.head.pages,
    mediaEver: walk.live.mediaEver,
    storeObjects: walk.store.objects,
    storeBytes: walk.store.bytes,
    databases: walk.databases,
  };
  await updateManifest(ctx.run.dir, (m) => {
    m.achieved = achieved;
    m.snapshot = { checkpoint: manifest.index, ...manifest.files };
  });
  return achieved;
}

/**
 * Builds the run's history, holding the run's lock. options: { maxMinutes, pilot } (pilot: stop after N
 * operations, then restore once and estimate the rest).
 */
export function build(id, options = {}) {
  return withRunLock(runDirOf(id), 'build', () => buildLocked(id, options));
}

async function buildLocked(id, options) {
  const offline = await openContext(id, { online: false });
  if (offline.manifest.downAt) throw new Error(`run ${id} was torn down`);
  const log = progressLog(offline.files.progress, null);
  const resumed = await recoverOffline(offline, undefined, log);
  const ctx = await buildContext(id);
  ctx.lastRestoreMs = offline.lastRestoreMs;
  log.total = ctx.plan.ops.length;
  const signal = {};
  const onSignal = (name) => () => (signal.stop = name);
  const handlers = { SIGINT: onSignal('SIGINT'), SIGTERM: onSignal('SIGTERM') };
  for (const [name, handler] of Object.entries(handlers)) process.on(name, handler);
  try {
    return await buildFrom(ctx, log, options, signal, resumed);
  } finally {
    for (const [name, handler] of Object.entries(handlers)) process.off(name, handler);
    await ctx.traces.drain();
  }
}

async function buildFrom(ctx, log, options, signal, resumed) {
  await truncateToCheckpoint(ctx.files, resumed);
  await writeState(ctx.files.state, { running: true, since: resumed.index });
  await rebuildState(ctx, resumed.index);
  const started = Date.now();
  let adjacentLeft = ADJACENT;
  let last = resumed;
  log.write(`build from ${resumed.index} of ${ctx.plan.ops.length}`);
  if (resumed.index > 0) await estimateAt(ctx, resumed.index, resumed, log);
  for (let index = resumed.index; index < ctx.plan.ops.length; index++) {
    const reason = stopReason(options, started, signal) ?? (options.pilot && index >= options.pilot ? 'pilot' : null);
    if (reason) return stopCleanly(ctx, log, index, last, reason);
    const opStart = performance.now();
    const record = await runOne(ctx, ctx.plan.ops[index], adjacentLeft-- > 0);
    await log.op(record, performance.now() - opStart, resumed.index);
    const { due, keep } = checkpointDueAt(ctx, index + 1, record.depthAfter);
    if (!due) continue;
    last = await checkpointAt(ctx, index + 1, keep, log, last);
    await estimateAt(ctx, index + 1, last, log);
    adjacentLeft = ADJACENT;
  }
  await writeState(ctx.files.state, { running: false, cleanStopAt: last.index, done: true });
  const achieved = await recordAchieved(ctx, last);
  log.write(`build done: ${JSON.stringify(achieved)}`);
  return { done: true, achieved };
}

function checkpointDueAt(ctx, next, depth) {
  const { every, depths } = ctx.plan.checkpointPolicy;
  const atDepth = depths.includes(depth) && !ctx.depthsTaken.has(depth);
  const atEnd = next === ctx.plan.ops.length;
  return { due: atDepth || atEnd || next % every === 0, keep: atDepth || atEnd };
}

/** A clean stop: a checkpoint at `index` (unless the last one is there); a pilot also restores it once. */
async function stopCleanly(ctx, log, index, last, reason) {
  let manifest = last;
  if (last.index !== index) manifest = await checkpointAt(ctx, index, false, log, last);
  let estimate = null;
  if (reason === 'pilot') {
    const times = await restoreCheckpoint(ctx.run, manifest, ctx.site);
    log.write(`pilot restore of checkpoint ${index}: ${JSON.stringify(times)}`);
    ctx.lastRestoreMs = Object.values(times).reduce((total, ms) => total + ms, 0);
    estimate = await estimateAt(ctx, index, manifest, log);
  }
  await writeState(ctx.files.state, { running: false, cleanStopAt: manifest.index, reason });
  log.write(`stopped cleanly at ${manifest.index}: ${reason}`);
  return { done: false, stoppedAt: manifest.index, reason, estimate };
}
