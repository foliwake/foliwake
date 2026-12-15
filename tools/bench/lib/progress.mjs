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
  return {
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
      const remaining = totalOps - record.index - 1;
      const end = new Date(Date.now() + (remaining / Math.max(rate, 1e-9)) * MINUTE_MS).toISOString();
      const free = await freeBytes(file.replace(/[^/]+$/, ''));
      write(`summary done=${record.index + 1}/${totalOps} rate=${rate.toFixed(1)}/min end≈${end} free=${gib(free)}`);
    },
  };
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

/**
 * The rest of the build: time (operations by kind, checkpoints at the last one's cost) and disk (each kept or
 * rotating checkpoint at the last snapshot's size, scaled by the depth still to come), against free disk.
 */
export async function estimate({ records, plan, nextIndex, checkpoint, checkpointsLeft, keptLeft, dir }) {
  const costs = perKind(records);
  const fallback = median(Object.values(costs)) ?? 0;
  const remaining = plan.ops.slice(nextIndex);
  const opsMs = remaining.reduce((total, op) => total + (costs[op.kind] ?? fallback), 0);
  const checkpointMs = Object.values(checkpoint.times).reduce((total, ms) => total + ms, 0);
  const growth = plan.depth / Math.max(1, checkpoint.depth);
  const snapshotBytes = checkpoint.files.data.bytes * growth;
  const diskBytes = snapshotBytes * (keptLeft + 3);
  const free = await freeBytes(dir);
  return {
    remainingOps: remaining.length,
    msPerKind: costs,
    etaMs: opsMs + checkpointsLeft * checkpointMs,
    diskBytes,
    freeBytes: free,
    enoughDisk: free >= DISK_MARGIN * diskBytes,
  };
}

export function estimateLine(value) {
  const eta = `${(value.etaMs / MINUTE_MS).toFixed(1)} min`;
  const disk = `disk=${gib(value.diskBytes)} free=${gib(value.freeBytes)}`;
  return `estimate remaining=${value.remainingOps} ops eta=${eta} ${disk}`;
}
