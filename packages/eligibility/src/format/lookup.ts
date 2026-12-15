// Membership of one key, given a parsed root and the bytes of the one shard it falls into.
// A damaged or missing shard is never an answer: only an empty place (`null`) or a parsed shard is.
import { type Digest, type EligibilityRoot, type SetName, isMemberOf, shardNumber } from './format.js';
import { type Parsed, parseShard } from './parse.js';

/** Where a member would be: its set's width, its place, and the digest of that place (`null`: empty). */
export interface ShardPlace {
  set: SetName;
  bits: number;
  shard: number;
  digest: Digest | null;
}

/**
 * `member` / `not_member`: an answer. `needs_shard`: read this digest and ask again with its bytes.
 * `damaged`: the shard failed the parser; the reader falls back to the walk.
 */
export type LookupOutcome =
  | { kind: 'member' }
  | { kind: 'not_member' }
  | { kind: 'needs_shard'; place: ShardPlace & { digest: Digest } }
  | { kind: 'damaged'; place: ShardPlace & { digest: Digest }; failure: Exclude<Parsed<never>, { ok: true }> };

/** The place of a member in a parsed root. The root must carry the set (its channel's sets only). */
export function shardPlace(root: EligibilityRoot, set: SetName, member: string): ShardPlace {
  const entry = root.sets[set];
  if (!entry) throw new RangeError(`eligibility: a ${root.channel} root has no set ${set}`);
  const shard = shardNumber(set, member, entry.bits);
  return { set, bits: entry.bits, shard, digest: entry.shards[shard]! };
}

/** Binary search over sorted members (the format's code unit order). */
export function sortedHas(members: readonly string[], member: string): boolean {
  let low = 0;
  let high = members.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (members[middle]! < member) low = middle + 1;
    else high = middle;
  }
  return members[low] === member;
}

/**
 * Looks a member up. A key not of the set's full shape is not a member (no set holds one). The shard bytes
 * are parsed again for this exact place on every call; a cached parse must keep its own place.
 */
export function lookupMember(
  root: EligibilityRoot,
  set: SetName,
  member: string,
  shardBytes?: Uint8Array,
): LookupOutcome {
  if (!root.sets[set]) throw new RangeError(`eligibility: a ${root.channel} root has no set ${set}`);
  if (!isMemberOf(set, member)) return { kind: 'not_member' };
  const place = shardPlace(root, set, member);
  if (place.digest === null) return { kind: 'not_member' };
  const located = { ...place, digest: place.digest };
  if (!shardBytes) return { kind: 'needs_shard', place: located };
  const parsed = parseShard(shardBytes, located);
  if (!parsed.ok) return { kind: 'damaged', place: located, failure: parsed };
  return { kind: sortedHas(parsed.value.members, member) ? 'member' : 'not_member' };
}
