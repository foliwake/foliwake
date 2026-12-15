// Shared helpers of the eligibility-index format tests: seeded members, whole-index reads, merges.
import '../isolate-ledger.js';
import assert from 'node:assert/strict';

import {
  buildEligibilityIndex,
  mergeEligibilityIndex,
  parseRoot,
  parseShard,
} from '@foliwake/release-formats/eligibility';

export const SITE = 'example';

/** A seeded generator (mulberry32): the same seed gives the same members on every run. */
export function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const word = (random) =>
  Math.floor(random() * 2 ** 32)
    .toString(16)
    .padStart(8, '0');

export function randomHex(random, digits) {
  let hex = '';
  while (hex.length < digits) hex += word(random);
  return hex.slice(0, digits);
}

const EXTENSIONS = ['png', 'webp', 'jpg', 'avif', 'svg', 'mp4', 'pdf'];

/** A random media file name; `prefix` fixes its first hex digits (skewed hashes). */
export function mediaMember(random, prefix = '', extension = undefined) {
  const ext = extension ?? EXTENSIONS[Math.floor(random() * EXTENSIONS.length)];
  return `${prefix}${randomHex(random, 64 - prefix.length)}.${ext}`;
}

export function mediaMembers(random, count, prefix = '', extension = undefined) {
  const members = new Set();
  while (members.size < count) members.add(mediaMember(random, prefix, extension));
  return [...members];
}

/** Random code release ids, `cd_<64 hex>`. */
export function codeIds(random, count) {
  const ids = new Set();
  while (ids.size < count) ids.add(`cd_${randomHex(random, 64)}`);
  return [...ids];
}

/** Fisher-Yates with the seeded generator. */
export function shuffled(random, items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function buildLive(media, code = []) {
  return buildEligibilityIndex({ site: SITE, channel: 'live', sets: { code, media } });
}

/** Every piece of an indexed build, by digest (what a store would hold). */
export function piecesOf(built, into = new Map()) {
  assert.equal(built.status, 'indexed');
  into.set(built.root.digest, built.root.bytes);
  for (const shard of built.shards) into.set(shard.digest, shard.bytes);
  return into;
}

/** Reads a whole index back through the strict parser: every member of every set. */
export function readAll(rootDigest, pieces, channel = 'live') {
  const root = parseRoot(pieces.get(rootDigest), { digest: rootDigest, site: SITE, channel });
  assert.ok(root.ok, root.message);
  const sets = {};
  for (const [set, entry] of Object.entries(root.value.sets)) {
    sets[set] = entry.shards.flatMap((digest, shard) => {
      if (digest === null) return [];
      const parsed = parseShard(pieces.get(digest), { digest, set, bits: entry.bits, shard });
      assert.ok(parsed.ok, parsed.message);
      return parsed.value.members;
    });
  }
  return { root: root.value, sets };
}

/** Merges additions into a stored root, loading the shards the merge asks for from `pieces`. */
export function mergeFromStore(rootDigest, additions, pieces, channel = 'live') {
  const base = parseRoot(pieces.get(rootDigest), { digest: rootDigest, site: SITE, channel });
  assert.ok(base.ok, base.message);
  const loaded = new Map();
  for (let round = 0; round < 3; round += 1) {
    const result = mergeEligibilityIndex({ base: base.value, additions, shards: loaded });
    if (result.status !== 'needs_shards') return result;
    for (const digest of result.digests) loaded.set(digest, pieces.get(digest));
  }
  assert.fail('a merge asked for shards more than twice');
}
