// Trouble the build looks for while it runs. Per operation: a main step several times slower than the running
// median of its kind. At a checkpoint: a kind whose time grows with depth faster than linearly. Samples next to
// a checkpoint (cold caches after the service restarted) are left out of the medians.
import { median } from './stats.mjs';

const SLOW_FACTOR = 5;
const MIN_SAMPLES = 5;
const WINDOW = 50;

export function anomalyTracker() {
  const byKind = new Map();
  const samplesOf = (kind) => byKind.get(kind) ?? byKind.set(kind, []).get(kind);
  return {
    /** Flags for one operation's main step; records the sample unless it is checkpoint-adjacent. */
    observe(record) {
      const ms = record.main?.serverMs;
      if (!Number.isFinite(ms)) return [];
      const samples = samplesOf(record.kind);
      const recent = samples.slice(-WINDOW).map((sample) => sample.ms);
      const typical = recent.length >= MIN_SAMPLES ? median(recent) : null;
      if (!record.adjacent) samples.push({ ms, depth: record.depthBefore });
      if (typical === null || ms <= SLOW_FACTOR * typical) return [];
      return [{ flag: 'slow', kind: record.kind, ms, median: typical, factor: Math.round((ms / typical) * 10) / 10 }];
    },
    /** Flags for kinds whose median time grew faster than depth between the first and the last window. */
    atCheckpoint() {
      const flags = [];
      for (const [kind, samples] of byKind) {
        if (samples.length < 2 * MIN_SAMPLES) continue;
        const first = samples.slice(0, Math.min(WINDOW, samples.length / 2));
        const last = samples.slice(-first.length);
        const timeGrowth = median(last.map((s) => s.ms)) / median(first.map((s) => s.ms));
        const depthGrowth = median(last.map((s) => s.depth)) / Math.max(1, median(first.map((s) => s.depth)));
        if (depthGrowth >= 2 && timeGrowth > depthGrowth)
          flags.push({ flag: 'superlinear', kind, timeGrowth, depthGrowth });
      }
      return flags;
    },
  };
}

/** Median of each phase of the `step` steps in `reports`, per report list. */
function phaseMedians(reports) {
  const times = {};
  for (const report of reports) {
    for (const [name, phase] of Object.entries(report.phases)) (times[name] ??= []).push(phase.totalMs);
  }
  return Object.fromEntries(Object.entries(times).map(([name, list]) => [name, median(list)]));
}

/**
 * Phases whose time grows faster than depth (design 3.3): for the main step `step`, each phase's median in the
 * first and the last window of complete phase reports (checkpoint-adjacent operations left out), against the
 * depth growth between those windows. `depthOf(index)` gives an operation's depth, or null when adjacent.
 */
export function phaseGrowthFlags(phases, depthOf, step = 'publish') {
  const reports = phases.filter(
    (report) => report.step === step && report.rootName && !report.incomplete && depthOf(report.index) !== null,
  );
  if (reports.length < 2 * MIN_SAMPLES) return [];
  const size = Math.min(WINDOW, Math.floor(reports.length / 2));
  const first = reports.slice(0, size);
  const last = reports.slice(-size);
  const depthGrowth =
    median(last.map((r) => depthOf(r.index))) / Math.max(1, median(first.map((r) => depthOf(r.index))));
  if (depthGrowth < 2) return [];
  const before = phaseMedians(first);
  const after = phaseMedians(last);
  const flags = [];
  for (const [name, now] of Object.entries(after)) {
    const timeGrowth = now / before[name];
    if (before[name] > 1 && timeGrowth > depthGrowth)
      flags.push({ flag: 'superlinear-phase', step, phase: name, timeGrowth, depthGrowth });
  }
  return flags;
}
