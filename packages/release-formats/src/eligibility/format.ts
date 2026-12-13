// Format 1 of the committed eligibility index: names, ceilings, member shapes and shard numbers.
// Pure: no store, no I/O. The format is described in packages/release-formats/README.md.
import { canonicalBytes } from '@foliwake/versioned-repository/canonical';

export const ROOT_SCHEMA = 'eligibility-root/1';
export const SHARD_SCHEMA = 'eligibility-shard/1';
export const HEAD_SCHEMA = 'eligibility-head/1';

/** The constants of format 1. They are part of the format: changing one needs a format compatibility decision. */
export const ELIGIBILITY_LIMITS = Object.freeze({
  /** Condition 1 of the layout rule: members per shard the layout aims at. */
  targetMembers: 1024,
  /** The deepest layout: 2^13 = 8,192 places per set. */
  maxBits: 13,
  /** Serialized size of one shard, in bytes. */
  shardMaxBytes: 256 * 1024,
  /** Serialized size of one root, in bytes. */
  rootMaxBytes: 2 * 1024 * 1024,
  /** Serialized size of one head record, in bytes. */
  headMaxBytes: 4 * 1024,
});

export type Channel = 'live' | 'preview';
export type SetName = 'code' | 'media' | 'preview/media';
export type Digest = `sha256:${string}`;

/** The set names of a channel, fixed by the format so they never depend on history. */
export const CHANNEL_SETS: Readonly<Record<Channel, readonly SetName[]>> = Object.freeze({
  live: Object.freeze(['code', 'media'] as const),
  preview: Object.freeze(['code', 'media', 'preview/media'] as const),
});

/** Values of the rootless form of the site release field. */
export const UNINDEXED_REASONS = Object.freeze(['overflow', 'damaged_base'] as const);
export type UnindexedReason = (typeof UNINDEXED_REASONS)[number];

/** A media member: the stored file name `<64 hex>.<ext>`, the origin's `MEDIA_FILE_NAME`, extension kept whole. */
export const MEDIA_MEMBER_PATTERN = /^[0-9a-f]{64}\.[a-z0-9]+$/;
/** A code member: a code release id, `cd_` and 32 to 64 hex digits, odd counts included. */
export const CODE_MEMBER_PATTERN = /^cd_[0-9a-f]{32,64}$/;
export const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
export const SITE_RELEASE_PATTERN = /^sr_[0-9a-f]{32,64}$/;

/** One set of a root: member count, layout width and one place per shard number (`null`: empty shard). */
export interface EligibilitySetEntry {
  count: number;
  bits: number;
  shards: (Digest | null)[];
}

/** A parsed or built `eligibility-root/1`. Its set names are exactly those of its channel. */
export interface EligibilityRoot {
  schema: typeof ROOT_SCHEMA;
  site: string;
  channel: Channel;
  sets: Partial<Record<SetName, EligibilitySetEntry>>;
}

/** A parsed or built `eligibility-shard/1`: sorted, unique members that all belong to this place. */
export interface EligibilityShard {
  schema: typeof SHARD_SCHEMA;
  set: SetName;
  bits: number;
  shard: number;
  members: string[];
}

/** A parsed or built `eligibility-head/1` (backfill only). */
export interface EligibilityHeadRecord {
  schema: typeof HEAD_SCHEMA;
  site: string;
  channel: Channel;
  site_release: string;
  root: Digest;
  epoch: number;
}

/** The site release field: exactly one of the two forms. */
export type EligibilityField =
  { epoch: number; root: Digest; unindexed?: never } | { epoch: number; unindexed: UnindexedReason; root?: never };

/** Bytes to store at `eligibility/sha256/<hex of digest>`, create-only. */
export interface StoredPiece {
  digest: Digest;
  bytes: Uint8Array;
}

export const isChannel = (value: unknown): value is Channel => value === 'live' || value === 'preview';

export const isSetOfChannel = (channel: Channel, value: unknown): value is SetName =>
  (CHANNEL_SETS[channel] as readonly unknown[]).includes(value);

export const isDigest = (value: unknown): value is Digest => typeof value === 'string' && DIGEST_PATTERN.test(value);

export const isValidBits = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= ELIGIBILITY_LIMITS.maxBits;

export const isValidEpoch = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** True when `member` has the full shape of a member of `set`. */
export function isMemberOf(set: SetName, member: unknown): member is string {
  if (typeof member !== 'string') return false;
  return set === 'code' ? CODE_MEMBER_PATTERN.test(member) : MEDIA_MEMBER_PATTERN.test(member);
}

/** The hex digits that give a member its shard number: the file's hash, or the digits after `cd_`. */
export function memberHex(set: SetName, member: string): string {
  return set === 'code' ? member.slice('cd_'.length) : member.slice(0, 64);
}

/**
 * The shard number of a member: the first `bits` bits of its hex. Every member has at least 128 bits of hex,
 * and `bits` is at most 13, so the first four digits always suffice.
 */
export function shardNumber(set: SetName, member: string, bits: number): number {
  if (!isValidBits(bits)) throw new RangeError(`eligibility: bits must be 0..${ELIGIBILITY_LIMITS.maxBits}`);
  const top16 = Number.parseInt(memberHex(set, member).slice(0, 4), 16);
  return top16 >>> (16 - bits);
}

/** The canonical object of a shard. Keys are sorted by `canonicalBytes`. */
export function shardObject(set: SetName, bits: number, shard: number, members: string[]): EligibilityShard {
  return { schema: SHARD_SCHEMA, set, bits, shard, members };
}

/**
 * The exact serialized size of a shard, without serializing its members: the frame of an empty shard plus,
 * per member, its characters and two quotes, and the commas between them. Exact because members are ASCII
 * (their patterns), so JSON adds nothing but the quotes. Tests compare it with `canonicalBytes`.
 */
export function shardByteLength(set: SetName, bits: number, shard: number, memberChars: number, count: number) {
  const frame = canonicalBytes(shardObject(set, bits, shard, [])).length;
  return frame + memberChars + 2 * count + Math.max(count - 1, 0);
}

/** Sorted by UTF-16 code units of the whole string (the format's order), without duplicates. */
export function sortedUnique(members: Iterable<string>): string[] {
  return [...new Set(members)].sort();
}

/** The key prefix of a channel's index objects: live at the store root, preview under `preview/`. */
const channelKeyPrefix = (channel: Channel): string => (channel === 'preview' ? 'preview/' : '');

/** `[preview/]eligibility/sha256/<hex>`: a root or a shard, by the SHA-256 of its bytes. */
export function eligibilityPieceKey(channel: Channel, digest: Digest): string {
  if (!isDigest(digest)) throw new TypeError('eligibility: a piece key needs sha256:<64 hex>');
  return `${channelKeyPrefix(channel)}eligibility/sha256/${digest.slice('sha256:'.length)}`;
}

/** `[preview/]eligibility/heads/<site release>.json`: a head record (backfill only). */
export function eligibilityHeadKey(channel: Channel, siteRelease: string): string {
  if (!SITE_RELEASE_PATTERN.test(siteRelease)) throw new TypeError('eligibility: not a site release id');
  return `${channelKeyPrefix(channel)}eligibility/heads/${siteRelease}.json`;
}
