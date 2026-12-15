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
