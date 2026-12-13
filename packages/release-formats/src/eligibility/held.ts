// A packed shard kept with the place it was parsed for. A cache hit answers only a lookup for that same digest,
// set, width and shard number; any other place must parse the bytes again against its own rules.
import type { Digest, EligibilityShard } from './format.js';
import type { ShardPlace } from './lookup.js';
import {
  type PackedCodeShard,
  type PackedMediaShard,
  packCodeMembers,
  packMediaMembers,
  packedByteLength,
  packedCodeHas,
  packedMediaHas,
} from './packed.js';

export interface HeldShard {
  readonly place: Readonly<ShardPlace & { digest: Digest }>;
  readonly packed: PackedMediaShard | PackedCodeShard;
}

/** `other_place`: this held shard was parsed for another place; parse the bytes again for the one asked. */
export type HeldLookup = 'member' | 'not_member' | 'other_place';

/** Packs a shard returned by `parseShard` together with the digest and place it was parsed for. */
export function holdShard(shard: EligibilityShard, digest: Digest): HeldShard {
  const place = Object.freeze({ set: shard.set, bits: shard.bits, shard: shard.shard, digest });
  const packed = shard.set === 'code' ? packCodeMembers(shard.members) : packMediaMembers(shard.members);
  return { place, packed };
}

const samePlace = (a: ShardPlace, b: ShardPlace): boolean =>
  a.digest === b.digest && a.set === b.set && a.bits === b.bits && a.shard === b.shard;

/** Looks a member up in a held shard, for the place the caller's root names for it. */
export function heldLookup(held: HeldShard, place: ShardPlace, member: string): HeldLookup {
  if (!samePlace(held.place, place)) return 'other_place';
  const has =
    place.set === 'code'
      ? packedCodeHas(held.packed as PackedCodeShard, member)
      : packedMediaHas(held.packed as PackedMediaShard, member);
  return has ? 'member' : 'not_member';
}

/** Bytes a held shard keeps, for a memory budget (payload only, not the JavaScript object overhead). */
export const heldByteLength = (held: HeldShard): number => packedByteLength(held.packed);
