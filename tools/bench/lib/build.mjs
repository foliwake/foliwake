// The build's steps (the loop is build-loop.mjs): one planned operation through the server, timed, checked
// and appended to the series at once; checkpoints with their flags and estimates; and the resume point:
// after any unclean stop the last verified checkpoint is restored unconditionally and the series truncated
// to that checkpoint's offsets.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { checkOp, liveRecord, previewRecord } from './checks.mjs';
import { checkpoints, restoreCheckpoint, rotateCheckpoints, takeCheckpoint } from './checkpoint.mjs';
import { executeOp } from './ops.mjs';
import { estimate, estimateLine } from './progress.mjs';
import { appendLine, readLines, truncateTo } from './series.mjs';

const readState = (file) => readFile(file, 'utf8').then(JSON.parse, () => ({}));

/** Restores the last checkpoint unless the previous build stopped cleanly on exactly that checkpoint. */
async function resumePoint(ctx, log) {
  const all = await checkpoints(ctx.run);
  const last = all.at(-1);
  if (!last) throw new Error('no checkpoint: run `up` first');
  const state = await readState(ctx.files.state);
  if (state.cleanStopAt !== last.index || state.running) {
    log.write(`restore checkpoint ${last.index} (previous stop was not clean at it)`);
    const times = await restoreCheckpoint(ctx.run, last);
    log.write(`restored in ${JSON.stringify(times)}`);
  }
  await truncateTo(ctx.files.series, last.offsets.series);
  await truncateTo(ctx.files.phases, last.offsets.phases);
  return last;
}

/** Live releases by plan index, from the series (rollbacks name their targets by plan index). */
function liveReleases(records) {
  const live = new Map();
  for (const record of records) if (record.type === 'op' && record.movedLive) live.set(record.index, record.live);
  return live;
}

const stripResult = ({ result, ...step }) => ({
  ...step,
  engineOp: result?.operationId ?? null,
  siteRelease: result?.siteRelease ?? null,
});

async function keepEvidence(ctx, op, evidence) {
  await mkdir(ctx.files.evidence, { recursive: true });
  const file = path.join(ctx.files.evidence, `op-${String(op.index).padStart(6, '0')}.json`);
  await writeFile(file, JSON.stringify({ op, ...evidence }, null, 2));
  return file;
}

/** Runs one operation: executes, checks, records. Throws (after keeping evidence) on a failure. */
async function runOne(ctx, op, adjacent) {
  const status = () => ctx.core.call('sites.status', { site: ctx.site });
  const before = await status();
  const started = performance.now();
  let main;
  try {
    main = await executeOp(ctx, op);
  } catch (error) {
    const file = await keepEvidence(ctx, op, { error: String(error.stack ?? error), steps: ctx.steps, before });
    throw new Error(`operation ${op.index} (${op.kind}) failed: ${error.message}; evidence in ${file}`);
  }
  const totalMs = performance.now() - started;
  const after = await status();
  const check = await checkOp(ctx, op, before, after, main);
  const record = {
    type: 'op',
    index: op.index,
    kind: op.kind,
    event: op.event ?? null,
    at: new Date().toISOString(),
    adjacent,
    depthBefore: before.live.generation,
    depthAfter: after.live.generation,
    movedLive: op.expect.live,
    pagesTouched: (op.edits?.length ?? 0) + (op.unpublish?.length ?? 0),
    totalMs,
    main: { name: main.name, op: main.op, serverMs: main.serverMs, clientMs: main.clientMs },
    steps: ctx.steps.map(stripResult),
    live: liveRecord(after.live),
    preview: previewRecord(after.preview),
    media: check.media,
    problems: check.problems,
  };
  record.flags = ctx.anomalies.observe(record);
  appendLine(ctx.files.series, record);
  for (const step of ctx.steps) {
    const entry = {
      index: op.index,
      step: step.name,
      op: step.op,
      trace: step.trace,
      flagged: record.flags.length > 0,
    };
    ctx.traces.add(entry);
  }
  if (op.expect.live) ctx.liveOf.set(op.index, record.live);
  if (check.problems.length) {
    const file = await keepEvidence(ctx, op, { problems: check.problems, before, after, steps: ctx.steps });
    throw new Error(`operation ${op.index} (${op.kind}): ${check.problems.join('; ')}; evidence in ${file}`);
  }
  return record;
}

async function checkpointAt(ctx, next, keep, log) {
  const last = ctx.plan.ops[next - 1];
  const expected = { depth: last.expect.depthAfter, livePages: last.expect.livePages, preview: true };
  const manifest = await takeCheckpoint(ctx, next, expected, { keep });
  ctx.depthsTaken.add(expected.depth);
  await rotateCheckpoints(ctx.run, ctx.plan.checkpointPolicy.keep);
  log.write(`checkpoint ${next} depth=${expected.depth} times=${JSON.stringify(manifest.times)}`);
  for (const flag of ctx.anomalies.atCheckpoint()) {
    appendLine(ctx.files.series, { type: 'flag', index: next, ...flag });
    log.write(`FLAG ${JSON.stringify(flag)}`);
  }
  return manifest;
}

/** Prints the estimate of the rest; refuses to go on without enough free disk. */
async function estimateAt(ctx, next, manifest, log) {
  const left = ctx.plan.ops.length - next;
  const checkpointsLeft = Math.ceil(left / ctx.plan.checkpointPolicy.every) + ctx.plan.checkpointPolicy.depths.length;
  const records = await readLines(ctx.files.series);
  const keptLeft = ctx.plan.checkpointPolicy.depths.filter((depth) => !ctx.depthsTaken.has(depth)).length + 1;
  const inputs = { records, plan: ctx.plan, nextIndex: next, checkpoint: manifest, checkpointsLeft, keptLeft };
  const value = await estimate({ ...inputs, dir: ctx.run.dir });
  log.write(estimateLine(value));
  appendLine(ctx.files.series, { type: 'estimate', index: next, ...value });
  if (!value.enoughDisk) throw new Error(`stopping: not enough free disk for the rest (${estimateLine(value)})`);
  return value;
}

export { checkpointAt, estimateAt, liveReleases, resumePoint, runOne };
