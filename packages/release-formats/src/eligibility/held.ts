// A packed shard kept with the place it was parsed for. A cache hit answers only a lookup for that same digest,
// set, width and shard number; any other place must parse the bytes again against its own rules.
import type { Digest } from './format.js';
import type { ShardPlace } from './lookup.js';
import { type Parsed, type ShardContext, parseShard } from './parse.js';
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

/**
 * Parses shard bytes for a place and packs them with that digest and place. The binding is made here, from the
 * bytes that hashed to the digest, so a held shard can never carry another shard's members.
 */
export function holdShard(bytes: Uint8Array, context: ShardContext): Parsed<HeldShard> {
  // One snapshot of the context: the digest checked against the bytes is the digest the shard is held under.
  const { digest, set, bits, shard } = context;
  const place = Object.freeze({ digest, set, bits, shard });
  const parsed = parseShard(bytes, place);
  if (!parsed.ok) return parsed;
  const { members } = parsed.value;
  const packed = set === 'code' ? packCodeMembers(members) : packMediaMembers(members);
  return { ok: true, value: { place: place as HeldShard['place'], packed } };
}

const samePlace = (a: ShardPlace, b: ShardPlace): boolean =>
  a.digest === b.digest && a.set === b.set && a.bits === b.bits && a.shard === b.shard;

/** Looks a member up in a held shard, for the place the caller's root names for it. */
export function heldLookup(held: HeldShard, place: ShardPlace, member: string): HeldLookup {
  if (!samePlace(held.place, place)) return 'other_place';
  // Dispatch on the held place, checked equal above: a caller's object is not read again.
  const has =
    held.place.set === 'code'
      ? packedCodeHas(held.packed as PackedCodeShard, member)
      : packedMediaHas(held.packed as PackedMediaShard, member);
  return has ? 'member' : 'not_member';
}

/** Bytes a held shard keeps, for a memory budget (payload only, not the JavaScript object overhead). */
export const heldByteLength = (held: HeldShard): number => packedByteLength(held.packed);
