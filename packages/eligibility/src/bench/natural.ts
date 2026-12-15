// The natural run of the combined-peak benchmark (MEASUREMENT ONLY), for throughput: the record read, the
// asset copies and cold index requests (a root, then a shard) start together and run as they will. Memory
// is sampled, so its figure is a sampled Node estimate: it can include garbage and can miss allocations
// inside a synchronous parse. The held run gives the simultaneous occupancy.
import type { PieceWork } from '../work/pieces.js';
import type { BenchPlugins } from './plugins.js';
import {
  type BenchOptions,
  type PieceValue,
  type Prepared,
  assetCopy,
  heldBytes,
  indexWork,
  pieceKey,
  pieceOutcome,
  pieceReader,
  recordRead,
  tally,
} from './common.js';

interface Sampler {
  sample(): void;
  peak(): number;
  stop(): void;
}

/** What the natural run measured. */
export interface NaturalResult {
  sampledPeakAboveCachesBytes: number;
  durationMs: number;
  requestsPerSecond: number;
  p50Ms: number;
  p95Ms: number;
  outcomes: Record<string, number>;
}

function createSampler(plugins: BenchPlugins, sampleMs: number): Sampler {
  let peak = 0;
  const sample = () => {
    peak = Math.max(peak, heldBytes(plugins.memory()));
  };
  const timer = setInterval(sample, sampleMs);
  return { sample, peak: () => peak, stop: () => clearInterval(timer) };
}

// A request is answered only when its root and then its shard were read and accepted. Any other outcome is
// reported as itself: the admission's `busy` or `aborted`, or the reader's `missing`, `oversize`, `refused`.
async function indexRequest(work: PieceWork<PieceValue>, rootKey: string, shardKey: string) {
  const started = performance.now();
  const root = pieceOutcome(await work.get(rootKey, 'root'));
  const outcome = root === 'ok' ? pieceOutcome(await work.get(shardKey, 'shard')) : `root ${root}`;
  return { outcome: outcome === 'ok' ? 'answered' : outcome, ms: performance.now() - started };
}

function percentile(values: readonly number[], fraction: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))] : 0;
}

function requestsOf(prepared: Prepared, work: PieceWork<PieceValue>, count: number) {
  return Array.from({ length: count }, (_, n) => {
    const root = prepared.roots[n % prepared.roots.length];
    const shard = prepared.shards[n % prepared.shards.length];
    return indexRequest(work, pieceKey(root.digest), pieceKey(shard.digest));
  });
}

/** Runs the natural scenario on prepared objects and caches. */
export async function runNatural(
  options: BenchOptions,
  plugins: BenchPlugins,
  prepared: Prepared,
): Promise<NaturalResult> {
  plugins.collectGarbage?.();
  const sampler = createSampler(plugins, options.sampleMs);
  const { work } = indexWork(
    options,
    pieceReader(prepared, async () => sampler.sample()),
  );
  const started = performance.now();
  const requests = requestsOf(prepared, work, options.requests);
  const background = [
    recordRead(prepared, plugins.decodeRecord).then(sampler.sample),
    ...prepared.assets.map((asset) => assetCopy(prepared, asset).then(sampler.sample)),
  ];
  const [done] = await Promise.all([Promise.all(requests), Promise.all(background)]);
  const durationMs = performance.now() - started;
  sampler.stop();
  const latencies = done.map((request) => request.ms);
  return {
    sampledPeakAboveCachesBytes: sampler.peak() - prepared.withCaches,
    durationMs,
    requestsPerSecond: done.length / (durationMs / 1000),
    p50Ms: percentile(latencies, 0.5),
    p95Ms: percentile(latencies, 0.95),
    outcomes: tally(done.map((request) => request.outcome)),
  };
}
