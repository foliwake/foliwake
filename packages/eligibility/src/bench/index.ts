// `@foliwake/eligibility/bench`: the internals of the eligibility benchmarks (MEASUREMENT ONLY; not production
// code). Imported only by the launchers under tools/perf, which parse arguments, load the store and decoder
// modules a run names, pass their functions in, and print. Nothing here loads a module by name.
import { type BenchOptions, prepare } from './common.js';
import { type HeldResult, runHeld } from './held.js';
import { type NaturalResult, runNatural } from './natural.js';
import type { BenchPlugins } from './plugins.js';

export { MEBIBYTE, type BenchOptions } from './common.js';
export type { HeldResult } from './held.js';
export type { NaturalResult } from './natural.js';
export {
  createStore,
  decodeRecord,
  type BenchPlugins,
  type BenchStore,
  type CreateStore,
  type DecodeRecord,
  type MemoryUsage,
  type OpenedObject,
  type StoreOptions,
} from './plugins.js';
export { measureSizes, type SizeFigures } from './sizes.js';

export type PeakMode = 'both' | 'held' | 'natural';

/** The figures of a combined-peak run; a run not asked for is null. */
export interface PeakResult {
  cachesBytes: number;
  held: HeldResult | null;
  natural: NaturalResult | null;
}

/** Fills the caches once, then runs the held and the natural scenarios the mode asks for. */
export async function runPeak(options: BenchOptions, plugins: BenchPlugins, mode: PeakMode): Promise<PeakResult> {
  const prepared = prepare(options, plugins);
  const held = mode === 'natural' ? null : await runHeld(options, plugins, prepared);
  const natural = mode === 'held' ? null : await runNatural(options, plugins, prepared);
  return { cachesBytes: prepared.cachesBytes, held, natural };
}
