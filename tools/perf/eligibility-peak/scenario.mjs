// One run of the combined peak (MEASUREMENT ONLY): caches filled, then at the same time a record read at
// its limit, background asset copies, and cold index requests through the admission module at its cap.
// Runtime-neutral: memory, store and decoder are passed in. The admission module is internal to the origin
// package, so its built file is imported.
import { createPieceWork, createWorkGate } from '../../../packages/origin/dist/eligibility-work.js';
import { holdShard, parseRoot } from '@foliwake/release-formats/eligibility';

import { CHANNEL, SITE, assetFiles, pieceKey, recordOfSize, rootsAtCeiling, shardsAtCeiling } from './fixtures.mjs';

const MEBIBYTE = 1024 * 1024;
const heldBytes = (usage) => usage.heapUsed + usage.arrayBuffers;

function buildObjects(options) {
  const roots = rootsAtCeiling(options.roots);
  const shards = shardsAtCeiling(options.shards);
  const record = recordOfSize(options.recordMiB);
  const assets = assetFiles(options.copies, options.copyMiB);
  const objects = new Map();
  const pieces = new Map();
  for (const piece of [...roots, ...shards]) {
    objects.set(pieceKey(piece.digest), piece.bytes);
    pieces.set(pieceKey(piece.digest), piece);
  }
  objects.set('records/bench', record.bytes);
  for (const asset of assets) objects.set(asset.key, asset.bytes);
  return { objects, pieces, roots, shards, record, assets };
}

// Parsed records held until the memory they add reaches `cacheMiB`: the record, body and index caches of an
// origin at their limits. Measured after a collection each time (when the runtime offers one), so garbage
// of the parse is not counted as cache.
function fillCaches(cacheMiB, plugins) {
  const text = new TextDecoder().decode(recordOfSize(1).bytes);
  const measured = () => {
    plugins.collectGarbage?.();
    return heldBytes(plugins.memory());
  };
  const start = measured();
  const held = [];
  while (measured() - start < cacheMiB * MEBIBYTE) held.push(JSON.parse(text));
  return held;
}

// Peaks of the memory figures. By default heap figures include garbage not yet collected, so they are an
// upper bound; with `live`, a collection runs before each explicit sample (after a read, after a parse), so
// those samples see live memory only. Interval samples never collect.
function createSampler(plugins, options) {
  const peak = { heap: 0, arrayBuffers: 0, combined: 0, rss: 0 };
  const record = () => {
    const now = plugins.memory();
    peak.heap = Math.max(peak.heap, now.heapUsed);
    peak.arrayBuffers = Math.max(peak.arrayBuffers, now.arrayBuffers);
    peak.combined = Math.max(peak.combined, now.heapUsed + now.arrayBuffers);
    peak.rss = Math.max(peak.rss, now.rss);
  };
  const sample = () => {
    if (options.live) plugins.collectGarbage?.();
    record();
  };
  const timer = options.live ? null : setInterval(record, options.sampleMs);
  return { sample, peak, stop: () => clearInterval(timer ?? undefined) };
}

function pieceReader(store, pieces, sampler) {
  return async ({ key, kind, declare }) => {
    const opened = await store.open(key);
    if (!opened) return { status: 'missing' };
    if (!declare(opened.size)) return { status: 'oversize' };
    const bytes = await opened.read();
    sampler.sample();
    const { digest, context } = pieces.get(key);
    const parsed =
      kind === 'root'
        ? parseRoot(bytes, { digest, site: SITE, channel: CHANNEL })
        : holdShard(bytes, { digest, ...context });
    sampler.sample();
    return parsed.ok ? { status: 'ok', value: parsed.value } : { status: 'refused', code: parsed.code };
  };
}

async function indexRequest(work, rootKey, shardKey) {
  const started = performance.now();
  const root = await work.get(rootKey, 'root');
  const shard = root.status === 'read' ? await work.get(shardKey, 'shard') : root;
  const status = shard.status === 'read' && shard.value.status === 'ok' ? 'answered' : 'incomplete';
  return { status, ms: performance.now() - started };
}

async function recordRead(store, decodeRecord, record, sampler) {
  const opened = await store.open('records/bench');
  const bytes = await opened.read();
  sampler.sample();
  const value = decodeRecord(bytes, { key: 'records/bench', digest: record.digest });
  sampler.sample();
  return value === undefined ? 0 : bytes.length;
}

async function assetCopy(store, asset, sampler) {
  const opened = await store.open(asset.key);
  const bytes = await opened.read();
  sampler.sample();
  await crypto.subtle.digest('SHA-256', bytes);
  return bytes.length;
}

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))] : 0;
}

// The fake store's objects are outside an isolate in production, so the figures that matter are the caches
// (memory they added) and the work at once (the peak above the baseline), and their sum.
function summary(requests, sampler, memory, durationMs) {
  const answered = requests.filter((request) => request.status === 'answered');
  const latencies = requests.map((request) => request.ms);
  const cachesBytes = heldBytes(memory.withCaches) - heldBytes(memory.beforeCaches);
  const peakWorkBytes = sampler.peak.combined - heldBytes(memory.withCaches);
  return {
    cachesBytes,
    peakWorkBytes,
    estimateBytes: cachesBytes + peakWorkBytes,
    baselineBytes: heldBytes(memory.withCaches),
    peakBytes: sampler.peak.combined,
    peakHeapBytes: sampler.peak.heap,
    peakArrayBufferBytes: sampler.peak.arrayBuffers,
    peakRssBytes: sampler.peak.rss,
    durationMs,
    requests: requests.length,
    answered: answered.length,
    incomplete: requests.length - answered.length,
    requestsPerSecond: requests.length / (durationMs / 1000),
    p50Ms: percentile(latencies, 0.5),
    p95Ms: percentile(latencies, 0.95),
  };
}

/** Runs the scenario once. `plugins`: { createStore, decodeRecord, memory, collectGarbage }. */
export async function runPeak(options, plugins) {
  const built = buildObjects(options);
  const store = plugins.createStore({ objects: built.objects, latencyMs: options.latencyMs });
  plugins.collectGarbage?.();
  const beforeCaches = plugins.memory();
  const caches = fillCaches(options.cacheMiB, plugins);
  plugins.collectGarbage?.();
  const withCaches = plugins.memory();
  const sampler = createSampler(plugins, options);
  const gate = createWorkGate({ piecesAtOnce: options.pieces, bytesAtOnce: options.bytesAtOnce });
  const read = pieceReader(store, built.pieces, sampler);
  const work = createPieceWork({ share: gate.share(), read, waitMs: options.waitMs });
  const started = performance.now();
  const requests = Array.from({ length: options.requests }, (_, n) => {
    const root = built.roots[n % built.roots.length];
    const shard = built.shards[n % built.shards.length];
    return indexRequest(work, pieceKey(root.digest), pieceKey(shard.digest));
  });
  const background = [
    recordRead(store, plugins.decodeRecord, built.record, sampler),
    ...built.assets.map((asset) => assetCopy(store, asset, sampler)),
  ];
  const [done] = await Promise.all([Promise.all(requests), Promise.all(background)]);
  const durationMs = performance.now() - started;
  sampler.stop();
  const result = summary(done, sampler, { beforeCaches, withCaches }, durationMs);
  return { ...result, cachedValues: caches.length, gate: gate.limits };
}
