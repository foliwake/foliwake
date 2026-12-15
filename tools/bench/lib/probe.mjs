// Scenario A, publish against history length: the kept depth checkpoints are restored and the SAME 10-page
// publish (push, preview, publish of the probe pages at one fixed revision) runs on each, `reps` times, each
// time from the restored checkpoint, interleaved across depths. Every step's times and phase report are kept
// apart; each probe is checked: live advanced by one with the probe's publish, and the ten pages carry the
// probe revision. The probe is the first operation after a restore (a cold process), and is reported as such.
import { markerOf } from './content.mjs';
import { PROBE_PAGES, PROBE_REV } from './generate.mjs';
import { request, textOf } from './http.mjs';
import { executeOp } from './ops.mjs';
import { assertEndpoint } from './ownership.mjs';
import { folderAfter } from './plan-model.mjs';
import { phaseReport } from './traces.mjs';

/** The probe operation: the probe pages at revision PROBE_REV, published. */
function probeOp() {
  const edits = PROBE_PAGES.map((id) => ({ id, rev: PROBE_REV }));
  return { index: -1, kind: 'publish', edits, publish: PROBE_PAGES };
}

/** What is wrong with the probe's result (empty: right). */
async function probeProblems(ctx, before, main) {
  const after = await ctx.core.call('sites.status', { site: ctx.site });
  const problems = [];
  if (after.live.generation !== before.live.generation + 1) problems.push('live did not advance by one');
  if (after.live.operation !== main.result?.operationId) problems.push('live names another operation');
  for (const id of PROBE_PAGES) {
    const response = await request(ctx.port, `${ctx.liveBase}${ctx.pathOf.get(id)}`).catch(() => null);
    if (response?.status !== 200 || !textOf(response).includes(markerOf(id, PROBE_REV))) {
      problems.push(`${id} is not at the probe revision`);
    }
  }
  return problems;
}

/** The probe on the installation as `checkpoint` left it (already restored). */
async function runProbe(ctx, checkpoint) {
  await assertEndpoint(ctx.run);
  ctx.folder = folderAfter(ctx.plan.pages, ctx.plan.ops.slice(0, checkpoint.index));
  const before = await ctx.core.call('sites.status', { site: ctx.site });
  const started = performance.now();
  const main = await executeOp(ctx, probeOp()).catch((error) => ({ error }));
  const totalMs = performance.now() - started;
  if (main.error) return { depth: checkpoint.depth, totalMs, problems: [main.error.message], correct: false };
  const problems = await probeProblems(ctx, before, main);
  const steps = [];
  for (const { result, ...step } of ctx.steps) {
    steps.push({ ...step, report: await phaseReport(ctx.run.jaegerPort, step.trace) });
  }
  const times = { totalMs, mainServerMs: main.serverMs, mainClientMs: main.clientMs };
  return { depth: checkpoint.depth, ...times, steps, problems, correct: problems.length === 0 };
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
