// `measure`: the scenarios of B1 on a built run: A (publish against depth), C (cold delivery), D (warm
// delivery, concurrency, open loop, bursts) and E (Docker's walk cost against depth). Raw samples go to
// measure.json; the manifest records the cache state each scenario started from. Every answer is checked: a
// wrong answer or a failed request fails its scenario, and the command, after the evidence is written.
// The run ends restored to its final state. Holds the run's lock.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { checkpoints, restoreCheckpoint } from './checkpoint.mjs';
import { openContext, runDirOf } from './context.mjs';
import { markerOf } from './content.mjs';
import { burst, closedLoop, coldKeys, openLoop, walkAtDepth, warmKeys, warmUp } from './delivery.mjs';
import { reservedKeys } from './keys.mjs';
import { updateManifest } from './manifest.mjs';
import { publishAtDepth } from './probe.mjs';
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

async function measureLocked(id) {
  const ctx = await openContext(id);
  const settings = ctx.plan.measure;
  const { depths, final } = await depthCheckpoints(ctx);
  const restore = (checkpoint) => restoreCheckpoint(ctx.run, checkpoint, ctx.site);
  const keys = await reservedKeys(ctx);
  const started = new Date().toISOString();
  const A = await publishAtDepth(ctx, { checkpoints: depths, reps: settings.probeReps, restore });
  const walkKeys = keys.filter((key) => ['oldest-only-media', 'never-published-media'].includes(key.name));
  const E = await walkAtDepth(ctx, { checkpoints: depths, keys: walkKeys, reps: settings.walkReps, restore });
  await restore(final);
  const { C, D } = await deliveryScenarios(ctx, keys, settings);
  const failures = failuresOf({ A, C, D, E });
  const depthsMeasured = depths.map((checkpoint) => checkpoint.depth);
  const finished = new Date().toISOString();
  const file = path.join(ctx.run.dir, 'measure.json');
  await writeFile(file, JSON.stringify({ started, finished, keys, depthsMeasured, failures, A, C, D, E }));
  await updateManifest(ctx.run.dir, (m) => (m.scenarios = { cacheState: CACHE_STATES, depths: depthsMeasured }));
  if (Object.keys(failures).length) throw new Error(`wrong answers ${JSON.stringify(failures)}; evidence in ${file}`);
  return { file };
}

/** Runs the scenarios holding the run's lock; returns where the raw samples are. */
export function measure(id) {
  return withRunLock(runDirOf(id), 'measure', () => measureLocked(id));
}
