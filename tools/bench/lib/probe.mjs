// Scenario A, publish against history length: the kept depth checkpoints are restored and the SAME 10-page
// publish (push, preview, publish of the probe pages at one fixed revision) runs on each, `reps` times, each
// time from the restored checkpoint, interleaved across depths. Every step's times are kept apart.
import { PROBE_PAGES, PROBE_REV } from './generate.mjs';
import { executeOp } from './ops.mjs';
import { folderAfter } from './plan-model.mjs';

/** The probe operation: the probe pages at revision PROBE_REV, published. */
function probeOp() {
  const edits = PROBE_PAGES.map((id) => ({ id, rev: PROBE_REV }));
  return { index: -1, kind: 'publish', edits, publish: PROBE_PAGES };
}

/** The probe on the installation as `checkpoint` left it (already restored). */
async function runProbe(ctx, checkpoint) {
  ctx.folder = folderAfter(ctx.plan.pages, ctx.plan.ops.slice(0, checkpoint.index));
  const started = performance.now();
  const main = await executeOp(ctx, probeOp());
  const totalMs = performance.now() - started;
  const steps = ctx.steps.map(({ result, ...step }) => step);
  return { depth: checkpoint.depth, totalMs, mainServerMs: main.serverMs, mainClientMs: main.clientMs, steps };
}

/** Runs the probe `reps` times at every checkpoint, interleaved; `restore(checkpoint)` resets each time. */
export async function publishAtDepth(ctx, { checkpoints, reps, restore }) {
  const samples = [];
  for (let rep = 0; rep < reps; rep++) {
    for (const checkpoint of checkpoints) {
      const restoreTimes = await restore(checkpoint);
      samples.push({ rep, restoreTimes, ...(await runProbe(ctx, checkpoint)) });
    }
  }
  return samples;
}
