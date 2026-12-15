#!/usr/bin/env node
// Measured sizes of format 1 of the eligibility index (MEASUREMENT ONLY; no store, no network):
//
//   node tools/perf/eligibility-sizes.mjs [count ...]      default: 10000 100000 500000
//
// For each count, a live index of that many uniform random media names (64 hex, a dot, a 3- or 4-letter
// extension) and 50 code ids is built; the script prints the layout, the mean and largest shard, all shards,
// the root, the packed in-memory size and the build time. The figures in packages/eligibility/README.md
// come from this script. The measurement is `measureSizes` of `@foliwake/eligibility/bench`.
import { measureSizes } from '@foliwake/eligibility/bench';

const counts = process.argv.slice(2).map(Number);
console.table((counts.length ? counts : [10_000, 100_000, 500_000]).map(measureSizes));
