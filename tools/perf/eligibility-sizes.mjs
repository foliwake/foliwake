#!/usr/bin/env node
// Measured sizes of format 1 of the eligibility index (MEASUREMENT ONLY; no store, no network):
//
//   node tools/perf/eligibility-sizes.mjs [count ...]      default: 10000 100000 500000
//
// For each count, a live index of that many uniform random media names (64 hex, a dot, a 3- or 4-letter
// extension) and 50 code ids is built; the script prints the layout, the mean and largest shard, all shards,
// the root, the packed in-memory size and the build time. The figures in packages/release-formats/README.md
// come from this script.
import { createHash } from 'node:crypto';

import {
  buildEligibilityIndex,
  packMediaMembers,
  packedByteLength,
  parseRoot,
  parseShard,
} from '@foliwake/release-formats/eligibility';

const EXTENSIONS = ['png', 'webp', 'jpg', 'avif'];

/** Deterministic names: the SHA-256 of a counter, so every run measures the same set. */
function mediaNames(count) {
  return Array.from({ length: count }, (_, i) => {
    const hex = createHash('sha256').update(`media-${i}`).digest('hex');
    return `${hex}.${EXTENSIONS[i % EXTENSIONS.length]}`;
  });
}

function codeIds(count) {
  return Array.from({ length: count }, (_, i) => `cd_${createHash('sha256').update(`code-${i}`).digest('hex')}`);
}

function measure(count) {
  const media = mediaNames(count);
  const started = performance.now();
  const built = buildEligibilityIndex({ site: 'bench', channel: 'live', sets: { code: codeIds(50), media } });
  const buildMs = performance.now() - started;
  if (built.status !== 'indexed') throw new Error(`overflow at ${count}: ${JSON.stringify(built.diagnostics)}`);
  const root = parseRoot(built.root.bytes, { digest: built.root.digest, site: 'bench', channel: 'live' }).value;
  const entry = root.sets.media;
  const sizes = new Map(built.shards.map((shard) => [shard.digest, shard.bytes]));
  let packed = 0;
  const shardBytes = entry.shards.map((digest, shard) => {
    const bytes = sizes.get(digest);
    const members = parseShard(bytes, { digest, set: 'media', bits: entry.bits, shard }).value.members;
    packed += packedByteLength(packMediaMembers(members));
    return bytes.length;
  });
  const all = shardBytes.reduce((sum, size) => sum + size, 0);
  return {
    files: count,
    bits: entry.bits,
    shards: shardBytes.length,
    meanMembers: Math.round(count / shardBytes.length),
    meanShardKB: (all / shardBytes.length / 1000).toFixed(1),
    largestShardKB: (Math.max(...shardBytes) / 1000).toFixed(1),
    allShardsMB: (all / 1e6).toFixed(2),
    rootKB: (built.root.bytes.length / 1000).toFixed(1),
    packedMB: (packed / 1e6).toFixed(2),
    buildMs: Math.round(buildMs),
  };
}

const counts = process.argv.slice(2).map(Number);
console.table((counts.length ? counts : [10_000, 100_000, 500_000]).map(measure));
