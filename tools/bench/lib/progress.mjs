// The build's progress log (readable with `tail` in the morning): one line per operation, a summary line per
// minute (done, remaining, rate, estimated end, disk), and at every checkpoint an estimate of the rest of the
// build from what it measured so far (time per operation by kind, checkpoint cost, snapshot size).
import { statfs } from 'node:fs/promises';

import { appendText } from './series.mjs';
import { median } from './stats.mjs';

const MINUTE_MS = 60_000;
const DISK_MARGIN = 1.5;

const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;
const gib = (bytes) => `${(bytes / 2 ** 30).toFixed(2)} GiB`;

export async function freeBytes(dir) {
  const info = await statfs(dir);
  return info.bavail * info.bsize;
}

export function progressLog(file, totalOps) {
  let lastSummary = Date.now();
  const started = Date.now();
  let done = 0;
  const write = (line) => appendText(file, `${new Date().toISOString()} ${line}`);
  const log = {
    /** Operations in the plan (set later when the plan is read after recovery). */
    total: totalOps,
    write,
    /** One operation finished. */
    async op(record, totalMs, startIndex) {
      done = record.index + 1 - startIndex;
      const main = record.main ? `${record.main.name}=${Math.round(record.main.serverMs)}ms` : '';
      const flags = record.flags?.length ? ` FLAGS ${record.flags.map((flag) => flag.flag).join(',')}` : '';
      write(`#${record.index} ${record.kind} depth=${record.depthAfter} ${main} total=${seconds(totalMs)}${flags}`);
      if (Date.now() - lastSummary < MINUTE_MS) return;
      lastSummary = Date.now();
      const rate = done / ((Date.now() - started) / MINUTE_MS);
      const remaining = log.total - record.index - 1;
      const end = new Date(Date.now() + (remaining / Math.max(rate, 1e-9)) * MINUTE_MS).toISOString();
      const free = await freeBytes(file.replace(/[^/]+$/, ''));
      write(`summary done=${record.index + 1}/${log.total} rate=${rate.toFixed(1)}/min end≈${end} free=${gib(free)}`);
    },
  };
  return log;
}

/** Milliseconds per operation of each kind, from the series records (checkpoint-adjacent ones excluded). */
function perKind(records) {
  const byKind = {};
  for (const record of records) {
    if (record.type !== 'op' || record.adjacent) continue;
    (byKind[record.kind] ??= []).push(record.totalMs);
  }
  return Object.fromEntries(Object.entries(byKind).map(([kind, values]) => [kind, median(values.slice(-50))]));
}

/** Bytes the run's files gained per operation so far (series, phase reports, kept traces). */
function filesPerOp(fileBytes, opsDone) {
  return opsDone > 0 ? fileBytes / opsDone : 0;
}

/**
 * The disk the rest needs, item by item: snapshots (kept ones still to come, the rotating ones, one being
 * written and its verification copy) at the final depth's size, the working data volume at that size, the
 * project archives, and the series, phases and traces still to be written.
 */
function diskBudget({ checkpoint, plan, keptLeft, rotating, fileBytes, opsDone, remainingOps }) {
  const growth = plan.depth / Math.max(1, checkpoint.depth);
  const snapshot = checkpoint.files.data.bytes * growth;
  return {
    snapshots: snapshot * (keptLeft + rotating + 1),
    verifyCopy: snapshot,
    workingVolume: snapshot,
    projectArchives: checkpoint.files.project.bytes * (keptLeft + rotating + 1),
    seriesAndTraces: filesPerOp(fileBytes, opsDone) * remainingOps,
  };
}

/**
 * The rest of the build: time (operations by kind, checkpoints at the last one's cost, one restore at the last
 * measured restore's cost) and disk (diskBudget), against free disk with a margin.
 */
export async function estimate(input) {
  const { records, plan, nextIndex, checkpoint, checkpointsLeft, restoreMs = 0, dir } = input;
  const costs = perKind(records);
  const fallback = median(Object.values(costs)) ?? 0;
  const remaining = plan.ops.slice(nextIndex);
  const opsMs = remaining.reduce((total, op) => total + (costs[op.kind] ?? fallback), 0);
  const checkpointMs = Object.values(checkpoint.times).reduce((total, ms) => total + ms, 0);
  const budget = diskBudget({ ...input, opsDone: nextIndex, remainingOps: remaining.length });
  const diskBytes = Object.values(budget).reduce((total, bytes) => total + bytes, 0);
  const free = await freeBytes(dir);
  return {
    remainingOps: remaining.length,
    msPerKind: costs,
    etaMs: opsMs + checkpointsLeft * checkpointMs + restoreMs,
    diskBytes,
    budget,
    freeBytes: free,
    enoughDisk: free >= DISK_MARGIN * diskBytes,
  };
}

export function estimateLine(value) {
  const eta = `${(value.etaMs / MINUTE_MS).toFixed(1)} min`;
  const disk = `disk=${gib(value.diskBytes)} free=${gib(value.freeBytes)}`;
  return `estimate remaining=${value.remainingOps} ops eta=${eta} ${disk}`;
}
