#!/usr/bin/env node
// The combined-peak benchmark of the eligibility index (MEASUREMENT ONLY; not run in CI). It simulates, at
// the same time, what a Worker isolate may have to hold at its worst:
//   - caches filled to their limit (--cache-mib, default 52);
//   - one record read at its limit, verified and parsed by the pluggable decoder (--record-mib, default 12);
//   - background asset copies held whole until hashed (--copies x --copy-mib, default 4 x 4 MiB);
//   - cold index requests, each a root and a shard at their ceilings, through the coalescing and admission
//     module at its cap (--requests, --roots, --shards, --pieces, --bytes-mib, --wait-ms).
// It prints the memory the caches added, the peak above them while the work runs (heap and array buffers),
// their sum against the isolate, the throughput and the request latencies. The objects of the default store
// are held by this process but would be remote in production, so they are left out of the sum.
//
//   node --expose-gc tools/perf/eligibility-peak.mjs [options]
//   node --expose-gc --max-old-space-size=128 tools/perf/eligibility-peak.mjs --isolate-mib 128
//
// Options (defaults are the figures of the design, section 7.6):
//   --requests 50  --roots 1  --shards 50  --pieces 4  --bytes-mib 4  --wait-ms 2000  --latency-ms 20
//   --cache-mib 52  --record-mib 12  --copies 4  --copy-mib 4  --sample-ms 2  --isolate-mib 128
//   --store <module>     a module exporting createStore (tools/perf/eligibility-peak/plugins.mjs)
//   --decoder <module>   a module exporting decodeRecord (the same file describes the interface)
//   --live               collect garbage before each explicit sample: live memory, not an upper bound
//   --json               print the result as JSON
//
// Without --live the heap peak includes garbage not yet collected, so it is an upper bound. The decisive
// check is a run under an enforced limit: --max-old-space-size here, the isolate's own limit on a Worker.
//
// For the gate before indexed delivery is switched on, the run is repeated with the real release-record
// decoder (--decoder) and the real read path (--store: the broker over an S3 store, read through the
// Worker's streaming adapter), and once inside the Worker runtime itself, where scenario.mjs runs unchanged
// with a memory probe of that runtime. The cap and the wait are fixed from those runs.
import { parseArgs } from 'node:util';

import { loadPlugin } from './eligibility-peak/plugins.mjs';
import { runPeak } from './eligibility-peak/scenario.mjs';

const MEBIBYTE = 1024 * 1024;

const NUMBER_OPTIONS = {
  requests: 50,
  roots: 1,
  shards: 50,
  pieces: 4,
  'bytes-mib': 4,
  'wait-ms': 2000,
  'latency-ms': 20,
  'cache-mib': 52,
  'record-mib': 12,
  copies: 4,
  'copy-mib': 4,
  'sample-ms': 2,
  'isolate-mib': 128,
};

function parsedOptions() {
  const numbers = Object.fromEntries(Object.keys(NUMBER_OPTIONS).map((name) => [name, { type: 'string' }]));
  const { values } = parseArgs({
    options: {
      ...numbers,
      store: { type: 'string' },
      decoder: { type: 'string' },
      live: { type: 'boolean' },
      json: { type: 'boolean' },
    },
  });
  const number = (name) => {
    const value = Number(values[name] ?? NUMBER_OPTIONS[name]);
    if (!Number.isFinite(value) || value < 0) throw new Error(`--${name} must be a non-negative number`);
    return value;
  };
  return { values, number };
}

function scenarioOptions(values, number) {
  return {
    requests: number('requests'),
    roots: Math.max(1, number('roots')),
    shards: Math.max(1, number('shards')),
    pieces: number('pieces'),
    bytesAtOnce: Math.round(number('bytes-mib') * MEBIBYTE),
    waitMs: number('wait-ms'),
    latencyMs: number('latency-ms'),
    cacheMiB: number('cache-mib'),
    recordMiB: number('record-mib'),
    copies: number('copies'),
    copyMiB: number('copy-mib'),
    sampleMs: Math.max(1, number('sample-ms')),
    live: values.live === true,
  };
}

const mib = (bytes) => (bytes / MEBIBYTE).toFixed(1);

function printTable(result, isolateMiB) {
  console.table({
    'caches, MiB': mib(result.cachesBytes),
    'work at once (peak above caches), MiB': mib(result.peakWorkBytes),
    'caches + work at once, MiB': mib(result.estimateBytes),
    [`fits ${isolateMiB} MiB`]: result.estimateBytes <= isolateMiB * MEBIBYTE,
    'process baseline (with the fake store), MiB': mib(result.baselineBytes),
    'process peak heap + array buffers, MiB': mib(result.peakBytes),
    'peak heap, MiB': mib(result.peakHeapBytes),
    'peak array buffers, MiB': mib(result.peakArrayBufferBytes),
    'peak RSS, MiB': mib(result.peakRssBytes),
    'requests answered / incomplete': `${result.answered} / ${result.incomplete}`,
    'requests per second': result.requestsPerSecond.toFixed(1),
    'latency p50 / p95, ms': `${result.p50Ms.toFixed(0)} / ${result.p95Ms.toFixed(0)}`,
    'duration, ms': result.durationMs.toFixed(0),
  });
}

async function main() {
  const { values, number } = parsedOptions();
  const plugins = {
    createStore: await loadPlugin(values.store, 'createStore'),
    decodeRecord: await loadPlugin(values.decoder, 'decodeRecord'),
    memory: () => process.memoryUsage(),
    collectGarbage: globalThis.gc,
  };
  if (!globalThis.gc) console.error('note: run with --expose-gc for a stable baseline and for --live');
  const result = await runPeak(scenarioOptions(values, number), plugins);
  const isolateMiB = number('isolate-mib');
  if (values.json) console.log(JSON.stringify({ ...result, isolateMiB }, null, 2));
  else printTable(result, isolateMiB);
}

await main();
