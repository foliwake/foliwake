// `measure`: the scenarios of B1 on a built run: A (publish against depth), C (cold delivery), D (warm
// delivery, concurrency, bursts) and E (Docker's walk cost against depth). Raw samples go to measure.json;
// the manifest records the cache state each scenario started from. The run ends restored to its final state.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { checkpoints, restoreCheckpoint } from './checkpoint.mjs';
import { openContext } from './context.mjs';
import { burst, closedLoop, coldKeys, walkAtDepth, warmKeys } from './delivery.mjs';
import { reservedKeys } from './keys.mjs';
import { updateManifest } from './manifest.mjs';
import { publishAtDepth } from './probe.mjs';

const CACHE_STATES = {
  A: 'restored checkpoint, process just started (origin caches cold); OS page cache not dropped',
  C: 'process restarted before every request (origin caches cold); OS page cache not dropped',
  D: 'warm process for the repeated and concurrent requests; bursts on a just-restarted process',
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

/** Distinct live pages for the concurrency mix and the distinct-key burst. */
function pageMix(ctx, keys, count) {
  const ids = Object.keys(ctx.plan.finalLive).slice(0, count);
  return ids.map((id) => ({ name: id, path: ctx.pathOf.get(id), expect: { status: 200 } }));
}

async function deliveryScenarios(ctx, keys, settings) {
  const C = await coldKeys(ctx, keys, settings.walkReps);
  const warm = await warmKeys(ctx, keys, settings.warmRequests);
  const mix = pageMix(ctx, keys, settings.burst);
  const concurrency = [];
  for (const clients of settings.concurrency)
    concurrency.push(await closedLoop(ctx, mix, clients, settings.warmRequests));
  const head = keys.find((key) => key.name === 'head-only-page');
  const bursts = {
    oneKey: await burst(
      ctx,
      Array.from({ length: settings.burst }, () => head),
    ),
    distinctKeys: await burst(ctx, mix),
  };
  return { C, D: { warm, concurrency, bursts } };
}

/** Runs the scenarios; returns where the raw samples are. */
export async function measure(id) {
  const ctx = await openContext(id);
  const settings = ctx.plan.measure;
  const { depths, final } = await depthCheckpoints(ctx);
  const restore = (checkpoint) => restoreCheckpoint(ctx.run, checkpoint);
  const keys = await reservedKeys(ctx);
  const started = new Date().toISOString();
  const A = await publishAtDepth(ctx, { checkpoints: depths, reps: settings.probeReps, restore });
  const walkKeys = keys.filter((key) => ['oldest-only-media', 'never-published-media'].includes(key.name));
  const E = await walkAtDepth(ctx, { checkpoints: depths, keys: walkKeys, reps: settings.walkReps, restore });
  await restore(final);
  const { C, D } = await deliveryScenarios(ctx, keys, settings);
  const file = path.join(ctx.run.dir, 'measure.json');
  const depthsMeasured = depths.map((checkpoint) => checkpoint.depth);
  await writeFile(
    file,
    JSON.stringify({ started, finished: new Date().toISOString(), keys, depthsMeasured, A, C, D, E }),
  );
  await updateManifest(ctx.run.dir, (m) => (m.scenarios = { cacheState: CACHE_STATES, depths: depthsMeasured }));
  return { file };
}
