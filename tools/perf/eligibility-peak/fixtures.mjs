// Objects of the combined-peak benchmark (MEASUREMENT ONLY): index pieces at their ceilings, a release-like
// record at a chosen size, asset files. Deterministic: the same options give the same bytes on every run.
import { canonicalBytes, digestBytes, sha256Hex } from '@foliwake/versioned-repository/canonical';
import {
  CHANNEL_SETS,
  ELIGIBILITY_LIMITS,
  ROOT_SCHEMA,
  shardByteLength,
  shardObject,
} from '@foliwake/release-formats/eligibility';

export const SITE = 'bench';
export const CHANNEL = 'preview';
const MEDIA_EXTENSION = 'webp';
const MEBIBYTE = 1024 * 1024;

export const pieceKey = (digest) => `eligibility/sha256/${digest.slice('sha256:'.length)}`;

/** Media members of one shard at width 0: every member belongs to place 0, so any hash will do. */
function mediaMembers(label, count) {
  const members = Array.from({ length: count }, (_, i) => `${sha256Hex(`${label}-${i}`)}.${MEDIA_EXTENSION}`);
  return members.sort();
}

/** How many media members fit one shard of width 0 under the shard ceiling: each costs its quotes and a comma. */
function membersAtCeiling() {
  const memberChars = 64 + 1 + MEDIA_EXTENSION.length;
  const frame = shardByteLength('media', 0, 0, 0, 0);
  return Math.floor((ELIGIBILITY_LIMITS.shardMaxBytes - frame + 1) / (memberChars + 3));
}

/** `count` distinct shards, each as close to the shard ceiling as whole members allow. */
export function shardsAtCeiling(count) {
  const members = membersAtCeiling();
  return Array.from({ length: count }, (_, n) => {
    const bytes = canonicalBytes(shardObject('media', 0, 0, mediaMembers(`shard-${n}`, members)));
    return { digest: digestBytes(bytes), bytes, context: { set: 'media', bits: 0, shard: 0 } };
  });
}

/** One set entry at the deepest layout, every place named. */
function fullSetEntry(label) {
  const places = 2 ** ELIGIBILITY_LIMITS.maxBits;
  const shards = Array.from({ length: places }, (_, n) => `sha256:${sha256Hex(`${label}-${n}`)}`);
  return { count: places * ELIGIBILITY_LIMITS.targetMembers, bits: ELIGIBILITY_LIMITS.maxBits, shards };
}

/** `count` distinct preview roots: three sets at the deepest layout, about 1.8 MB, under the root ceiling. */
export function rootsAtCeiling(count) {
  return Array.from({ length: count }, (_, n) => {
    const sets = Object.fromEntries(CHANNEL_SETS[CHANNEL].map((name) => [name, fullSetEntry(`root-${n}-${name}`)]));
    const bytes = canonicalBytes({ schema: ROOT_SCHEMA, site: SITE, channel: CHANNEL, sets });
    if (bytes.length > ELIGIBILITY_LIMITS.rootMaxBytes) throw new Error('bench root over the root ceiling');
    return { digest: digestBytes(bytes), bytes };
  });
}

/** A record shaped like a content release: many entries of a path and a digest, about `mebibytes` in all. */
export function recordOfSize(mebibytes) {
  const target = Math.round(mebibytes * MEBIBYTE);
  const entry = (n) => [`pages/section-${n % 97}/page-${n}.html`, { digest: `sha256:${sha256Hex(`page-${n}`)}` }];
  const perEntry = JSON.stringify(Object.fromEntries([entry(0)])).length;
  const entries = Object.fromEntries(Array.from({ length: Math.ceil(target / perEntry) }, (_, n) => entry(n)));
  const bytes = canonicalBytes({ schema: 'bench-record/1', entries });
  return { digest: digestBytes(bytes), bytes };
}

/** Asset files of `mebibytes` each, filled with a repeating pattern. */
export function assetFiles(count, mebibytes) {
  return Array.from({ length: count }, (_, n) => {
    const bytes = Buffer.alloc(Math.round(mebibytes * MEBIBYTE), n + 1);
    return { key: `media/bench-asset-${n}`, bytes };
  });
}
