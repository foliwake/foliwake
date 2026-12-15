// Measured sizes of format 1 of the eligibility index (MEASUREMENT ONLY; no store, no network). For a count,
// a live index of that many uniform random media names (64 hex, a dot, a 3- or 4-letter extension) and 50
// code ids is built and measured: the layout, the mean and largest shard, all shards, the root, the packed
// in-memory size and the build time.
import { createHash } from 'node:crypto';

import { buildEligibilityIndex } from '../format/build.js';
import type { Digest, EligibilityRoot } from '../format/format.js';
import { packMediaMembers, packedByteLength } from '../format/packed.js';
import { parseRoot, parseShard } from '../format/parse.js';

const EXTENSIONS = ['png', 'webp', 'jpg', 'avif'];

/** The figures of one count, as the launcher prints them. */
export interface SizeFigures {
  files: number;
  bits: number;
  shards: number;
  meanMembers: number;
  meanShardKB: string;
  largestShardKB: string;
  allShardsMB: string;
  rootKB: string;
  packedMB: string;
  buildMs: number;
}

/** Deterministic names: the SHA-256 of a counter, so every run measures the same set. */
function mediaNames(count: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const hex = createHash('sha256').update(`media-${i}`).digest('hex');
    return `${hex}.${EXTENSIONS[i % EXTENSIONS.length]}`;
  });
}

function codeIds(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `cd_${createHash('sha256').update(`code-${i}`).digest('hex')}`);
}

/** The media set's shard sizes in place order, and their packed in-memory size. */
function mediaShardSizes(root: EligibilityRoot, pieces: Map<Digest, Uint8Array>) {
  const entry = root.sets.media!;
  let packed = 0;
  const shardBytes = entry.shards.map((digest, shard) => {
    const bytes = pieces.get(digest!)!;
    const members = parseShard(bytes, { digest: digest!, set: 'media', bits: entry.bits, shard });
    if (!members.ok) throw new Error(`shard ${shard} does not parse: ${members.message}`);
    packed += packedByteLength(packMediaMembers(members.value.members));
    return bytes.length;
  });
  return { bits: entry.bits, shardBytes, packed };
}

/** Builds a live index of `count` media names and measures it. */
export function measureSizes(count: number): SizeFigures {
  const media = mediaNames(count);
  const started = performance.now();
  const built = buildEligibilityIndex({ site: 'bench', channel: 'live', sets: { code: codeIds(50), media } });
  const buildMs = performance.now() - started;
  if (built.status !== 'indexed') throw new Error(`overflow at ${count}: ${JSON.stringify(built.diagnostics)}`);
  const parsed = parseRoot(built.root.bytes, { digest: built.root.digest, site: 'bench', channel: 'live' });
  if (!parsed.ok) throw new Error(`the root does not parse: ${parsed.message}`);
  const pieces = new Map(built.shards.map((shard) => [shard.digest, shard.bytes]));
  const { bits, shardBytes, packed } = mediaShardSizes(parsed.value, pieces);
  const all = shardBytes.reduce((sum, size) => sum + size, 0);
  return {
    files: count,
    bits,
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
