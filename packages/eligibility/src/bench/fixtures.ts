// Objects of the combined-peak benchmark (MEASUREMENT ONLY): index pieces at their ceilings, a release-like
// record at a chosen size, asset files. Deterministic: the same options give the same bytes on every run.
import { type Digest, canonicalBytes, digestBytes, sha256Hex } from '@foliwake/versioned-repository/canonical';

import {
  CHANNEL_SETS,
  ELIGIBILITY_LIMITS,
  ROOT_SCHEMA,
  type Channel,
  type SetName,
  shardByteLength,
  shardObject,
} from '../format/format.js';
import { eligibilityKey } from '../format/keys.js';

export const SITE = 'bench';
export const CHANNEL: Channel = 'preview';
const MEDIA_EXTENSION = 'webp';
const MEBIBYTE = 1024 * 1024;

/** An object of the run: its digest and its bytes. */
export interface BenchObject {
  digest: Digest;
  bytes: Uint8Array;
}

/** A shard with the place it was built for. */
export interface BenchShard extends BenchObject {
  context: { set: SetName; bits: number; shard: number };
}

export interface BenchAsset {
  key: string;
  bytes: Uint8Array;
}

/** Pieces are stored under the live key shape: the run reads them by key, whatever their channel. */
export const pieceKey = (digest: Digest) => eligibilityKey('live', digest);

/** Media members of one shard at width 0: every member belongs to place 0, so any hash will do. */
function mediaMembers(label: string, count: number): string[] {
  const members = Array.from({ length: count }, (_, i) => `${sha256Hex(`${label}-${i}`)}.${MEDIA_EXTENSION}`);
  return members.sort();
}

/** How many media members fit one shard of width 0 under the shard ceiling: each costs its quotes and a comma. */
function membersAtCeiling(): number {
  const memberChars = 64 + 1 + MEDIA_EXTENSION.length;
  const frame = shardByteLength('media', 0, 0, 0, 0);
  return Math.floor((ELIGIBILITY_LIMITS.shardMaxBytes - frame + 1) / (memberChars + 3));
}

/** `count` distinct shards, each as close to the shard ceiling as whole members allow. */
export function shardsAtCeiling(count: number): BenchShard[] {
  const members = membersAtCeiling();
  return Array.from({ length: count }, (_, n) => {
    const bytes = canonicalBytes(shardObject('media', 0, 0, mediaMembers(`shard-${n}`, members)));
    return { digest: digestBytes(bytes), bytes, context: { set: 'media', bits: 0, shard: 0 } };
  });
}

/** One set entry at the deepest layout, every place named. */
function fullSetEntry(label: string) {
  const places = 2 ** ELIGIBILITY_LIMITS.maxBits;
  const shards = Array.from({ length: places }, (_, n) => `sha256:${sha256Hex(`${label}-${n}`)}`);
  return { count: places * ELIGIBILITY_LIMITS.targetMembers, bits: ELIGIBILITY_LIMITS.maxBits, shards };
}

/** `count` distinct preview roots: three sets at the deepest layout, about 1.8 MB, under the root ceiling. */
export function rootsAtCeiling(count: number): BenchObject[] {
  return Array.from({ length: count }, (_, n) => {
    const sets = Object.fromEntries(CHANNEL_SETS[CHANNEL].map((name) => [name, fullSetEntry(`root-${n}-${name}`)]));
    const bytes = canonicalBytes({ schema: ROOT_SCHEMA, site: SITE, channel: CHANNEL, sets });
    if (bytes.length > ELIGIBILITY_LIMITS.rootMaxBytes) throw new Error('bench root over the root ceiling');
    return { digest: digestBytes(bytes), bytes };
  });
}

type RecordEntry = [string, { digest: string }];

const recordEntry = (n: number): RecordEntry => [
  `pages/section-${n % 97}/page-${n}.html`,
  { digest: `sha256:${sha256Hex(`page-${n}`)}` },
];

/** Bytes one entry adds to the serialized record: its key, a colon, its value, and a comma before it. */
const entryBytes = ([key, value]: RecordEntry, isFirst: boolean) =>
  JSON.stringify(key).length + 1 + JSON.stringify(value).length + (isFirst ? 0 : 1);

/**
 * The largest record shaped like a content release (entries of a path and a digest) whose serialized size is
 * within `maxBytes`. Entry sizes grow with their numbers, so each is counted, not extrapolated from the first.
 */
export function largestRecordWithin(maxBytes: number): BenchObject {
  const frame = canonicalBytes({ schema: 'bench-record/1', entries: {} }).length;
  const entries: RecordEntry[] = [];
  for (let size = frame, n = 0; ; n += 1) {
    const entry = recordEntry(n);
    size += entryBytes(entry, n === 0);
    if (size > maxBytes) break;
    entries.push(entry);
  }
  const bytes = canonicalBytes({ schema: 'bench-record/1', entries: Object.fromEntries(entries) });
  if (bytes.length > maxBytes) throw new Error(`bench record is ${bytes.length} bytes, over ${maxBytes}`);
  return { digest: digestBytes(bytes), bytes };
}

/** Asset files of `mebibytes` each, filled with a repeating pattern. */
export function assetFiles(count: number, mebibytes: number): BenchAsset[] {
  return Array.from({ length: count }, (_, n) => {
    const bytes = Buffer.alloc(Math.round(mebibytes * MEBIBYTE), n + 1);
    return { key: `media/bench-asset-${n}`, bytes };
  });
}
