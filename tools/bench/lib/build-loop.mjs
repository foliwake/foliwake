// `build`: the loop around build.mjs. One process at a time per run (the state file says `running`); a clean
// stop (time limit, signal, pilot end) ends on a checkpoint, anything else leaves `running` set, so the next
// build restores the last checkpoint first.
import { mkdir, writeFile } from 'node:fs/promises';

import { anomalyTracker } from './anomalies.mjs';
import { checkpointAt, estimateAt, liveReleases, resumePoint, runOne } from './build.mjs';
import { checkpoints, restoreCheckpoint } from './checkpoint.mjs';
import { openContext } from './context.mjs';
import { updateManifest } from './manifest.mjs';
import { folderAfter } from './plan-model.mjs';
import { progressLog } from './progress.mjs';
import { readLines } from './series.mjs';
import { traceCollector } from './traces.mjs';

const ADJACENT = 5;
const writeState = (file, state) => writeFile(file, JSON.stringify(state, null, 2));

async function buildContext(id) {
  const ctx = await openContext(id);
  await mkdir(ctx.files.traces, { recursive: true });
  ctx.anomalies = anomalyTracker();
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

/** Builds the run's history. options: { maxMinutes, pilot } (pilot: stop after N operations, then restore). */
export async function build(id, options = {}) {
  const ctx = await buildContext(id);
  const log = progressLog(ctx.files.progress, ctx.plan.ops.length);
  const signal = {};
  const onSignal = (name) => () => (signal.stop = name);
  const handlers = { SIGINT: onSignal('SIGINT'), SIGTERM: onSignal('SIGTERM') };
  for (const [name, handler] of Object.entries(handlers)) process.on(name, handler);
  try {
    return await buildFrom(ctx, log, options, signal);
  } finally {
    for (const [name, handler] of Object.entries(handlers)) process.off(name, handler);
    await ctx.traces.drain();
  }
}

async function buildFrom(ctx, log, options, signal) {
  const resumed = await resumePoint(ctx, log);
  await writeState(ctx.files.state, { running: true, since: resumed.index });
  await rebuildState(ctx, resumed.index);
  const started = Date.now();
  let adjacentLeft = ADJACENT;
  let last = resumed;
  log.write(`build from ${resumed.index} of ${ctx.plan.ops.length}`);
  for (let index = resumed.index; index < ctx.plan.ops.length; index++) {
    const reason = stopReason(options, started, signal) ?? (options.pilot && index >= options.pilot ? 'pilot' : null);
    if (reason) return stopCleanly(ctx, log, index, last, reason);
    const opStart = performance.now();
    const record = await runOne(ctx, ctx.plan.ops[index], adjacentLeft-- > 0);
    await log.op(record, performance.now() - opStart, resumed.index);
    const { due, keep } = checkpointDueAt(ctx, index + 1, record.depthAfter);
    if (!due) continue;
    last = await checkpointAt(ctx, index + 1, keep, log);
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
  if (last.index !== index) manifest = await checkpointAt(ctx, index, false, log);
  if (reason === 'pilot') {
    const times = await restoreCheckpoint(ctx.run, manifest);
    log.write(`pilot restore of checkpoint ${index}: ${JSON.stringify(times)}`);
    await estimateAt(ctx, index, manifest, log);
  }
  await writeState(ctx.files.state, { running: false, cleanStopAt: manifest.index, reason });
  log.write(`stopped cleanly at ${manifest.index}: ${reason}`);
  return { done: false, stoppedAt: manifest.index, reason };
}
