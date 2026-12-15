// The layout rule of format 1 and the canonical build of one set into shards.
// A pure function of the set: the same members give the same layout and the same bytes, whatever their order.
import { canonicalBytes, digestBytes } from '@foliwake/versioned-repository/canonical';

import {
  ELIGIBILITY_LIMITS,
  type Digest,
  type EligibilitySetEntry,
  type SetName,
  type StoredPiece,
  shardByteLength,
  shardNumber,
  shardObject,
} from './format.js';

const { maxBits, targetMembers, shardMaxBytes } = ELIGIBILITY_LIMITS;

/** A set laid out: its root entry and the shard objects it names (one per non-empty place). */
export interface BuiltSet {
  entry: EligibilitySetEntry;
  shards: StoredPiece[];
}

/** Members per place at a width, in member order (sorted input keeps every place sorted). */
export function partition(set: SetName, members: readonly string[], bits: number): string[][] {
  const places: string[][] = Array.from({ length: 2 ** bits }, () => []);
  for (const member of members) places[shardNumber(set, member, bits)]!.push(member);
  return places;
}

/** The serialized size of every place at `bits`, from per-member prefixes and lengths (no serialization). */
function placeSizes(set: SetName, top: Uint16Array, chars: Uint32Array, bits: number): number[] {
  const memberChars = new Array<number>(2 ** bits).fill(0);
  const counts = new Array<number>(2 ** bits).fill(0);
  for (let i = 0; i < top.length; i += 1) {
    const place = top[i]! >>> (maxBits - bits);
    memberChars[place]! += chars[i]!;
    counts[place]! += 1;
  }
  return counts.map((count, place) => (count ? shardByteLength(set, bits, place, memberChars[place]!, count) : 0));
}

/** The first 13 bits and the length of every member, computed once for all widths. */
function memberFacts(set: SetName, members: readonly string[]): { top: Uint16Array; chars: Uint32Array } {
  const top = new Uint16Array(members.length);
  const chars = new Uint32Array(members.length);
  members.forEach((member, i) => {
    top[i] = shardNumber(set, member, maxBits);
    chars[i] = member.length;
  });
  return { top, chars };
}

/** Condition 1 of the layout rule: the mean is at most the target, or the width is the deepest. */
export const meetsTarget = (count: number, bits: number): boolean =>
  count <= targetMembers * 2 ** bits || bits === maxBits;

/**
 * The layout rule: the smallest `bits` in 0..13 for which condition 1 holds and every shard serialized at
 * that width is at most `shardMaxBytes`. `null` when no width fits: the set overflows format 1.
 */
export function chooseBits(set: SetName, members: readonly string[]): number | null {
  const { top, chars } = memberFacts(set, members);
  for (let bits = 0; bits <= maxBits; bits += 1) {
    if (!meetsTarget(members.length, bits)) continue;
    if (Math.max(0, ...placeSizes(set, top, chars, bits)) <= shardMaxBytes) return bits;
  }
  return null;
}

/** The size of the largest shard of a set at the deepest width: what the near-limit warning watches. */
export function largestShardAtMaxBits(set: SetName, members: readonly string[]): number {
  const { top, chars } = memberFacts(set, members);
  return Math.max(0, ...placeSizes(set, top, chars, maxBits));
}

/** The stored bytes of one shard. Refuses (a bug, never a partial shard) bytes over the ceiling. */
export function shardPiece(set: SetName, bits: number, shard: number, members: string[]): StoredPiece {
  const bytes = canonicalBytes(shardObject(set, bits, shard, members));
  if (bytes.length > shardMaxBytes) throw new Error(`eligibility: shard ${set}/${bits}/${shard} over its ceiling`);
  return { digest: digestBytes(bytes) as Digest, bytes };
}

/** Builds a set at a given width: an entry naming every non-empty place by digest, and those shards. */
export function buildSetAt(set: SetName, members: readonly string[], bits: number): BuiltSet {
  const shards: StoredPiece[] = [];
  const places = partition(set, members, bits).map((placeMembers, place) => {
    if (placeMembers.length === 0) return null;
    const piece = shardPiece(set, bits, place, placeMembers);
    shards.push(piece);
    return piece.digest;
  });
  return { entry: { count: members.length, bits, shards: places }, shards };
}

/** Builds a set by the layout rule. `null` when it overflows format 1: nothing of it is built. */
export function buildSet(set: SetName, members: readonly string[]): BuiltSet | null {
  const bits = chooseBits(set, members);
  return bits === null ? null : buildSetAt(set, members, bits);
}
