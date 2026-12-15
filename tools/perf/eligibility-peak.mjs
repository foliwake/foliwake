#!/usr/bin/env node
// The combined-peak benchmark of the eligibility index (MEASUREMENT ONLY; not run in CI). With the caches
// filled to their limit (--cache-mib, default 52), two runs:
//
//   held      the largest record within --record-mib (default 12, the Worker's object limit) read and
//             decoded by the pluggable decoder, --copies x --copy-mib asset copies (default 4 x 4 MiB), and
//             index pieces at their ceilings (a preview root of about 1.8 MB, shards of about 256 KiB) read
//             through the coalescing and admission module at its cap, are all held at one barrier. Live
//             memory is measured once everything is held: the simultaneous occupancy above the caches.
//   natural   the same work, started together and run as it will, with cold index requests (a root, then a
//             shard): throughput, latencies and outcomes, with a sampled memory figure.
//
// Every figure is a Node estimate. Sampling can include garbage and miss allocations inside a synchronous
// parse, and Node's heap limit does not enforce an isolate's total budget, so this script gives no fit
// verdict. Whether the peak fits a Worker isolate is decided only by the enforced run below.
//
//   node --expose-gc tools/perf/eligibility-peak.mjs [options]
//
// Options (defaults are the figures of the design, section 7.6):
//   --mode both|held|natural   --requests 50  --roots 1  --shards 50  --pieces 4  --bytes-mib 4
//   --wait-ms 2000  --latency-ms 20  --cache-mib 52  --record-mib 12  --copies 4  --copy-mib 4
//   --sample-ms 2  --hold-timeout-ms 60000
//   --store <module>     a module exporting createStore (the interface: packages/eligibility/src/bench/plugins.ts)
//   --decoder <module>   a module exporting decodeRecord (the same file describes the interface)
//   --json               print the result as JSON
//
// For the gate before indexed delivery is switched on, the run is repeated with the real release-record
// decoder (--decoder) and the real read path (--store: the broker over an S3 store, read through the
// Worker's streaming adapter), and then inside the Worker runtime itself under its enforced memory limit,
// where the benchmark internals (`@foliwake/eligibility/bench`) run unchanged with that runtime's memory probe.
// The cap and the wait are fixed from those runs.
//
// This launcher parses the options, loads the modules a run names, passes their functions in and prints.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { MEBIBYTE, createStore, decodeRecord, runPeak } from '@foliwake/eligibility/bench';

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
  'hold-timeout-ms': 60_000,
};

function parsedOptions() {
  const numbers = Object.fromEntries(Object.keys(NUMBER_OPTIONS).map((name) => [name, { type: 'string' }]));
  const { values } = parseArgs({
    options: {
      ...numbers,
      mode: { type: 'string', default: 'both' },
      store: { type: 'string' },
      decoder: { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  if (!['both', 'held', 'natural'].includes(values.mode)) throw new Error('--mode must be both, held or natural');
  const number = (name) => {
    const value = Number(values[name] ?? NUMBER_OPTIONS[name]);
    if (!Number.isFinite(value) || value < 0) throw new Error(`--${name} must be a non-negative number`);
    return value;
  };
  return { values, number };
}

function scenarioOptions(number) {
  return {
    requests: Math.max(1, number('requests')),
    roots: Math.max(1, number('roots')),
    shards: Math.max(1, number('shards')),
    pieces: Math.max(1, number('pieces')),
    bytesAtOnce: Math.max(1, Math.round(number('bytes-mib') * MEBIBYTE)),
    waitMs: Math.round(number('wait-ms')),
    latencyMs: number('latency-ms'),
    cacheMiB: number('cache-mib'),
    recordBytes: Math.round(number('record-mib') * MEBIBYTE),
    copies: number('copies'),
    copyMiB: number('copy-mib'),
    sampleMs: Math.max(1, number('sample-ms')),
    holdTimeoutMs: number('hold-timeout-ms'),
  };
}

const DEFAULT_PLUGINS = { createStore, decodeRecord };

/** The exports of a plugin module given on the command line, or the benchmark's default. */
async function loadPlugin(modulePath, name) {
  if (!modulePath) return DEFAULT_PLUGINS[name];
  const loaded = await import(pathToFileURL(path.resolve(modulePath)).href);
  if (typeof loaded[name] !== 'function') throw new Error(`${modulePath} does not export ${name}()`);
  return loaded[name];
}

const mib = (bytes) => (bytes / MEBIBYTE).toFixed(1);
const outcomesText = (outcomes) =>
  Object.entries(outcomes)
    .map(([outcome, count]) => `${outcome} ${count}`)
    .join(', ');

function printHeld(result, cachesBytes) {
  console.log('Held run: simultaneous live occupancy (Node estimate, not a Worker verdict)');
  console.table({
    'caches, MiB': mib(cachesBytes),
    'held above caches, MiB': mib(result.heldBytes),
    'caches + held, MiB': mib(cachesBytes + result.heldBytes),
    'record read, bytes': result.recordBytes,
    'asset copies read, MiB': mib(result.heldAssetBytes),
    'index pieces held': result.heldPieces,
    'index piece bytes read / declared, MiB': `${mib(result.heldPieceBytes)} / ${mib(result.heldPieceDeclaredBytes)}`,
    'piece outcomes': outcomesText(result.outcomes),
  });
}

function printNatural(result) {
  console.log('Natural run: throughput (memory is a sampled Node estimate)');
  console.table({
    'sampled peak above caches, MiB': mib(result.sampledPeakAboveCachesBytes),
    'request outcomes': outcomesText(result.outcomes),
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
  if (!globalThis.gc) throw new Error('run with node --expose-gc: live figures need a collection');
  const options = scenarioOptions(number);
  const { cachesBytes, held, natural } = await runPeak(options, plugins, values.mode);
  if (values.json) {
    console.log(JSON.stringify({ estimate: 'node', cachesBytes, held, natural }, null, 2));
    return;
  }
  if (held) printHeld(held, cachesBytes);
  if (natural) printNatural(natural);
}

await main();
