// The build's steps (the loop is build-loop.mjs): one planned operation through the server, timed, checked
// and appended to the series at once; checkpoints with their flags and estimates; and the resume point:
// after any unclean stop the last verified checkpoint is restored unconditionally and the series truncated
// to that checkpoint's offsets. The build state is published atomically; a malformed one counts as unclean.
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { readJsonOr, writeJsonAtomic } from './atomic.mjs';
import { phaseGrowthFlags } from './anomalies.mjs';
import { checkOp, liveRecord, previewRecord } from './checks.mjs';
import { checkpoints, restoreCheckpoint, rotateCheckpoints, takeCheckpoint } from './checkpoint.mjs';
import { executeOp } from './ops.mjs';
import { ensureRunning } from './service.mjs';
import { estimate, estimateLine, freeBytes } from './progress.mjs';
import { appendLine, lengthOf, readLines, truncateTo } from './series.mjs';

/** The build state; a missing or malformed file is an unclean stop. */
export const readState = (file) => readJsonOr(file, { running: true, malformed: true });
export const writeState = (file, state) => writeJsonAtomic(file, state);

/** Whether the previous build stopped cleanly exactly on checkpoint `last`. */
export const cleanAt = (state, last) => state.running === false && state.cleanStopAt === last.index;

/** Refuses a series or phase file shorter than the checkpoint's offset: history would be missing. */
export async function checkOffsets(files, offsets) {
  for (const name of ['series', 'phases']) {
    const length = await lengthOf(files[name]);
    if (length < offsets[name]) {
      throw new Error(`${name} is ${length} bytes, shorter than its checkpoint offset ${offsets[name]}`);
    }
  }
}

const RECOVERY = { checkpoints, readState, checkOffsets, restore: restoreCheckpoint, ensureRunning };

/**
 * The recovery point, decided offline under the run lock, before anything authenticates: after an unclean
 * stop the last checkpoint is restored (and verified) before the service starts; after a clean stop on it the
 * stopped service is only started. Returns that checkpoint. `deps` replaces the steps in tests.
 */
export async function recoverOffline(ctx, deps = RECOVERY, log = { write() {} }) {
  const last = (await deps.checkpoints(ctx.run)).at(-1);
  if (!last) throw new Error('no checkpoint: run `up` first');
  await deps.checkOffsets(ctx.files, last.offsets);
  if (cleanAt(await deps.readState(ctx.files.state), last)) {
    await deps.ensureRunning(ctx.run);
    return last;
  }
  log.write(`restore checkpoint ${last.index} (previous stop was not clean at it)`);
  const times = await deps.restore(ctx.run, last, ctx.site);
  log.write(`restored in ${JSON.stringify(times)}`);
  ctx.lastRestoreMs = Object.values(times ?? {}).reduce((total, ms) => total + ms, 0);
  return last;
}

/** Truncates the series and phases to the checkpoint's offsets. */
export async function truncateToCheckpoint(files, last) {
  await truncateTo(files.series, last.offsets.series);
  await truncateTo(files.phases, last.offsets.phases);
}

/** Live releases by plan index, from the series (rollbacks name their targets by plan index). */
export function liveReleases(records) {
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
  await mkdir(ctx.files.evidence, { recursive: true, mode: 0o700 });
  const file = path.join(ctx.files.evidence, `op-${String(op.index).padStart(6, '0')}.json`);
  await writeFile(file, JSON.stringify({ op, ...evidence }, null, 2), { mode: 0o600 });
  return file;
}

/** Executes `op`; a failure keeps its evidence and stops the build. */
async function execute(ctx, op, before) {
  try {
    return await executeOp(ctx, op);
  } catch (error) {
    const file = await keepEvidence(ctx, op, { error: String(error.stack ?? error), steps: ctx.steps, before });
    throw new Error(`operation ${op.index} (${op.kind}) failed: ${error.message}; evidence in ${file}`);
  }
}

/** The series record of a finished operation. */
function recordOf(ctx, op, { adjacent, before, after, main, check, totalMs }) {
  return {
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
}

/** Queues every step's trace for its phase report. */
function scheduleTraces(ctx, record) {
  const flagged = record.flags.length > 0;
  for (const step of record.steps) {
    ctx.traces.add({ index: record.index, step: step.name, op: step.op, trace: step.trace, flagged });
  }
}

/**
 * Runs one operation: executes, checks, records. Throws (after keeping evidence) on a failure. The endpoint is
 * inspected again first, outside the operation's time, whatever the guard's one-second window says.
 */
export async function runOne(ctx, op, adjacent) {
  await ctx.guard.check({ fresh: true });
  const status = () => ctx.core.call('sites.status', { site: ctx.site });
  const before = await status();
  const started = performance.now();
  const main = await execute(ctx, op, before);
  const totalMs = performance.now() - started;
  const after = await status();
  const check = await checkOp(ctx, op, before, after, main);
  const record = recordOf(ctx, op, { adjacent, before, after, main, check, totalMs });
  record.flags = ctx.anomalies.observe(record);
  appendLine(ctx.files.series, record);
  scheduleTraces(ctx, record);
  if (op.expect.live) ctx.liveOf.set(op.index, record.live);
  if (check.problems.length) {
    const file = await keepEvidence(ctx, op, { problems: check.problems, before, after, steps: ctx.steps });
    throw new Error(`operation ${op.index} (${op.kind}): ${check.problems.join('; ')}; evidence in ${file}`);
  }
  return record;
}

/** The steps of a content operation whose phases are watched for superlinear growth. */
const PHASE_STEPS = ['sync', 'preview', 'publish'];

/** Operation depths by plan index, from the series; checkpoint-adjacent operations map to null. */
function depthsOf(records) {
  const depths = new Map();
  for (const record of records) {
    if (record.type === 'op') depths.set(record.index, record.adjacent ? null : record.depthBefore);
  }
  return (index) => depths.get(index) ?? null;
}

/** Superlinear phases of every watched step, from the series and the phase reports. */
export function phaseFlags(series, phases) {
  const depthOf = depthsOf(series);
  return PHASE_STEPS.flatMap((step) => phaseGrowthFlags(phases, depthOf, step));
}

/** Superlinear flags (kinds; sync, preview, publish phases) go to the series before the checkpoint offsets. */
async function flagsBefore(ctx, next, log) {
  await ctx.traces.drain();
  const growth = phaseFlags(await readLines(ctx.files.series), await readLines(ctx.files.phases));
  for (const flag of [...ctx.anomalies.atCheckpoint(), ...growth]) {
    appendLine(ctx.files.series, { type: 'flag', index: next, ...flag });
    log.write(`FLAG ${JSON.stringify(flag)}`);
  }
}

/** Refuses a checkpoint without room for one more snapshot (the last one's size, twice, with a margin). */
async function diskBefore(ctx, last) {
  const need = 3 * ((last?.files.data.bytes ?? 0) + (last?.files.project.bytes ?? 0));
  const free = await freeBytes(ctx.run.dir);
  if (free < need) throw new Error(`stopping before a checkpoint: ${free} bytes free, ${need} needed`);
}

export async function checkpointAt(ctx, next, keep, log, last) {
  const op = ctx.plan.ops[next - 1];
  const expected = { depth: op.expect.depthAfter, livePages: op.expect.livePages, preview: true };
  await flagsBefore(ctx, next, log);
  await diskBefore(ctx, last);
  const manifest = await takeCheckpoint(ctx, next, expected, { keep });
  ctx.depthsTaken.add(expected.depth);
  await rotateCheckpoints(ctx.run, ctx.plan.checkpointPolicy.keep);
  appendLine(ctx.files.diagnostics, { type: 'checkpoint', index: next, depth: expected.depth, ...manifest.times });
  log.write(`checkpoint ${next} depth=${expected.depth} times=${JSON.stringify(manifest.times)}`);
  return manifest;
}

/** The bytes of the files in `dir` (kept traces), 0 when it does not exist. */
async function folderBytes(dir) {
  const names = await readdir(dir).catch(() => []);
  let total = 0;
  for (const name of names) total += (await stat(path.join(dir, name)).catch(() => ({ size: 0 }))).size;
  return total;
}

/** The estimate of the rest (to the diagnostics file and the log); refuses to go on without enough disk. */
export async function estimateAt(ctx, next, manifest, log) {
  const policy = ctx.plan.checkpointPolicy;
  const left = ctx.plan.ops.length - next;
  const keptLeft = policy.depths.filter((depth) => !ctx.depthsTaken.has(depth)).length + 1;
  const traceBytes = await folderBytes(ctx.files.traces);
  const fileBytes = (await lengthOf(ctx.files.series)) + (await lengthOf(ctx.files.phases)) + traceBytes;
  const value = await estimate({
    records: await readLines(ctx.files.series),
    plan: ctx.plan,
    nextIndex: next,
    checkpoint: manifest,
    checkpointsLeft: Math.ceil(left / policy.every) + keptLeft,
    keptLeft,
    rotating: policy.keep,
    fileBytes,
    restoreMs: ctx.lastRestoreMs ?? 0,
    dir: ctx.run.dir,
  });
  log.write(estimateLine(value));
  const memory = { jaegerMemoryLimit: ctx.run.jaegerMemory };
  appendLine(ctx.files.diagnostics, { type: 'estimate', index: next, ...value, memory });
  if (!value.enoughDisk) throw new Error(`stopping: not enough free disk for the rest (${estimateLine(value)})`);
  return value;
}
