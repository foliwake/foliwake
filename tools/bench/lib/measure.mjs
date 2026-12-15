// `measure`: the scenarios of B1 on a built run: A (publish against depth), C (cold delivery), D (warm
// delivery, concurrency, open loop, bursts) and E (Docker's walk cost against depth). Raw samples go to
// measure.json; the manifest records the cache state each scenario started from. Every answer is checked: a
// wrong answer or a failed request fails its scenario, and the command, after the evidence and the summaries
// (results.json, report.md) of this measurement are written.
// The run ends restored to its final state. Holds the run's lock; from its first destructive step until the
// verified final restore the installation is marked dirty, so an interrupted measurement is recovered first.
import { completeManifest } from './achieved.mjs';
import { writeTextAtomic } from './atomic.mjs';
import { recoverOffline, writeState } from './build.mjs';
import { checkpoints, restoreCheckpoint } from './checkpoint.mjs';
import { openContext, readPlan, runDirOf } from './context.mjs';
import { markerOf } from './content.mjs';
import { burst, closedLoop, coldKeys, openLoop, walkAtDepth, warmKeys, warmUp } from './delivery.mjs';
import { reservedKeys } from './keys.mjs';
import { publishAtDepth } from './probe.mjs';
import { publishSummaries } from './report.mjs';
import { withRunLock } from './run-lock.mjs';

const CACHE_STATES = {
  A: 'restored checkpoint, process just started (origin caches cold); OS page cache not dropped',
  C: 'process restarted before every request (origin caches cold); OS page cache not dropped',
  D: 'warm process (keys and the page mix requested once first); bursts on a just-restarted process',
  E: 'restored checkpoint, process just started before every request; OS page cache not dropped',
};

/** The kept checkpoints, one per depth (the latest), oldest first, and the final one. */
async function depthCheckpoints(ctx) {
  const kept = (await checkpoints(ctx.run)).filter((checkpoint) => checkpoint.keep && checkpoint.depth > 2);
  const final = kept.find((checkpoint) => checkpoint.index === ctx.plan.ops.length);
  if (!final) throw new Error('the build has not finished: no final checkpoint');
  const byDepth = new Map(kept.map((checkpoint) => [checkpoint.depth, checkpoint]));
  return { depths: [...byDepth.values()], final };
}

/** Distinct live pages, each checked for its final revision, for the load cells and the distinct burst. */
function pageMix(ctx, count) {
  const ids = Object.keys(ctx.plan.finalLive).slice(0, count);
  const expect = (id) => ({ status: 200, marker: markerOf(id, ctx.plan.finalLive[id]) });
  return ids.map((id) => ({ name: id, path: ctx.pathOf.get(id), expect: expect(id) }));
}

async function loadCells(ctx, mix, settings) {
  const warmed = await warmUp(ctx, mix);
  const concurrency = [];
  for (const clients of settings.concurrency) {
    concurrency.push(await closedLoop(ctx, mix, clients, settings.warmRequests));
  }
  const open = await openLoop(ctx, mix, settings.openLoopRate, settings.warmRequests);
  return { warmed, concurrency, openLoop: open };
}

async function deliveryScenarios(ctx, keys, settings) {
  const C = await coldKeys(ctx, keys, settings.walkReps);
  const warmedKeys = await warmUp(ctx, keys);
  const warm = await warmKeys(ctx, keys, settings.warmRequests);
  const mix = pageMix(ctx, settings.burst);
  const { warmed, ...cells } = await loadCells(ctx, mix, settings);
  const head = keys.find((key) => key.name === 'head-only-page');
  const bursts = {
    oneKey: await burst(
      ctx,
      Array.from({ length: settings.burst }, () => head),
    ),
    distinctKeys: await burst(ctx, mix),
  };
  return { C, D: { warmUp: [...warmedKeys, ...warmed], warm, ...cells, bursts } };
}

/** Wrong answers (incorrect or failed requests, failed probes) per scenario; empty when all are right. */
export function failuresOf({ A, C, D, E }) {
  const wrong = (samples) => samples.filter((sample) => sample.correct !== true).length;
  const counts = {
    A: wrong(A),
    C: wrong(C),
    'D.warmUp': wrong(D.warmUp ?? []),
    'D.warm': wrong(Object.values(D.warm).flat()),
    'D.concurrency': wrong(D.concurrency.flatMap((cell) => cell.samples)),
    'D.openLoop': wrong(D.openLoop.samples),
    'D.bursts': wrong([...D.bursts.oneKey.samples, ...D.bursts.distinctKeys.samples]),
    E: wrong(E),
  };
  return Object.fromEntries(Object.entries(counts).filter(([, count]) => count > 0));
}

/**
 * The build states around a measurement: `dirty` from its first destructive step (restores and probe
 * publishes) is an unclean stop for recovery; `clean` again only after the final checkpoint was restored and
 * verified.
 */
export function measureStates(final) {
  return {
    dirty: { running: true, measuring: true, since: final.index },
    clean: { running: false, cleanStopAt: final.index, done: true, measured: true },
  };
}

/**
 * The order of a measurement: recover offline, complete run.json from the final checkpoint, open the online
 * context, mark dirty, the destructive scenarios (A, E), the verified final restore, mark clean, the read-only
 * scenarios (C, D). Any failure between `markDirty` and `markClean` leaves the installation dirty, so the next
 * build or measure restores it first.
 */
export async function measureSteps(steps) {
  await steps.recover();
  await steps.complete();
  await steps.open();
  await steps.markDirty();
  await steps.destructive();
  await steps.restoreFinal();
  await steps.markClean();
  return steps.readOnly();
}

/** Recovers the installation offline (an interrupted measurement or build), as `build` does. */
async function recover(id) {
  const offline = await openContext(id, { online: false });
  if (offline.manifest.downAt) throw new Error(`run ${id} was torn down`);
  await recoverOffline(offline);
}

/** Completes run.json from the final checkpoint (a build killed right after it left the fields empty). */
export async function completeFromFinal(id) {
  const offline = await openContext(id, { online: false });
  const plan = await readPlan(offline);
  await completeManifest(offline, (await depthCheckpoints({ ...offline, plan })).final);
}

/**
 * Records a completed measurement: its raw samples, then the summaries of exactly these samples, and only
 * then fails when an answer was wrong, so a failed measurement never leaves an earlier report in place.
 */
export async function recordMeasurement(ctx, measured) {
  const failures = failuresOf(measured);
  const finished = new Date().toISOString();
  const samples = { ...measured, cacheState: CACHE_STATES, failures, finished };
  await writeTextAtomic(ctx.files.measure, JSON.stringify(samples));
  const report = await publishSummaries(ctx);
  if (Object.keys(failures).length) {
    throw new Error(`wrong answers ${JSON.stringify(failures)}; evidence in ${ctx.files.measure}, report ${report}`);
  }
  return { file: ctx.files.measure, report };
}

async function measureLocked(id) {
  const state = {};
  return measureSteps({
    recover: () => recover(id),
    complete: () => completeFromFinal(id),
    open: async () => {
      state.ctx = await openContext(id);
      Object.assign(state, await depthCheckpoints(state.ctx));
      state.keys = await reservedKeys(state.ctx);
      state.restore = (checkpoint) => restoreCheckpoint(state.ctx.run, checkpoint, state.ctx.site);
      state.started = new Date().toISOString();
    },
    markDirty: () => writeState(state.ctx.files.state, measureStates(state.final).dirty),
    destructive: async () => {
      const { ctx, depths, keys, restore } = state;
      const settings = ctx.plan.measure;
      state.A = await publishAtDepth(ctx, { checkpoints: depths, reps: settings.probeReps, restore });
      const walkKeys = keys.filter((key) => ['oldest-only-media', 'never-published-media'].includes(key.name));
      state.E = await walkAtDepth(ctx, { checkpoints: depths, keys: walkKeys, reps: settings.walkReps, restore });
    },
    restoreFinal: () => state.restore(state.final),
    markClean: () => writeState(state.ctx.files.state, measureStates(state.final).clean),
    readOnly: async () => {
      const { C, D } = await deliveryScenarios(state.ctx, state.keys, state.ctx.plan.measure);
      const depthsMeasured = state.depths.map((checkpoint) => checkpoint.depth);
      const { started, keys, A, E } = state;
      return recordMeasurement(state.ctx, { started, keys, depthsMeasured, A, C, D, E });
    },
  });
}

/** Runs the scenarios holding the run's lock; returns where the raw samples are. */
export function measure(id) {
  return withRunLock(runDirOf(id), 'measure', () => measureLocked(id));
}
