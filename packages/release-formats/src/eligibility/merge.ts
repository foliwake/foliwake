// The union of a parent's root with new members (one publish), pure: the caller loads the shards
// it is asked for and calls again. The result is byte for byte the build of the union, when the base is the
// canonical root of its set (what `verify` checks); a shard that cannot be read is never treated as empty.
import {
  CHANNEL_SETS,
  ELIGIBILITY_LIMITS,
  type Digest,
  type EligibilityRoot,
  type EligibilitySetEntry,
  type SetName,
  type StoredPiece,
  shardByteLength,
  shardNumber,
  sortedUnique,
} from './format.js';
import { buildSet, meetsTarget, shardPiece } from './layout.js';
import {
  type EligibilityBuild,
  type EligibilityDiagnostic,
  type EligibilityAdditions,
  canonicalMembers,
  finishIndex,
  nearLimitWarning,
  overflow,
} from './build.js';
import { type Parsed, parseShard } from './parse.js';

/**
 * `unchanged`: every addition is a member already; name the base root (same bytes), write nothing.
 * `warnings` of `indexed` and `unchanged`: the width of every set; the largest shard of the places changed.
 * `needs_shards`: load these digests from the store and call again with them.
 * `damaged`: a shard the merge must read failed the parser; the base cannot be merged into.
 */
export type EligibilityMerge =
  | EligibilityBuild
  | { status: 'unchanged'; root: StoredPiece; warnings: EligibilityDiagnostic[] }
  | { status: 'needs_shards'; digests: Digest[] }
  | { status: 'damaged'; digest: Digest; failure: Exclude<Parsed<never>, { ok: true }> };

/** The result of one set: its new entry and shards, or a reason the whole merge stops. */
type SetMerge =
  | { kind: 'same' }
  | { kind: 'built'; entry: EligibilitySetEntry; shards: StoredPiece[]; members: readonly string[] }
  | { kind: 'stop'; result: EligibilityMerge };

type ShardBytes = ReadonlyMap<string, Uint8Array>;

/** Members held by the base at each touched place, read from the given shard bytes under the parser. */
function readPlaces(set: SetName, entry: EligibilitySetEntry, places: Iterable<number>, bytes: ShardBytes) {
  const held = new Map<number, string[]>();
  const missing: Digest[] = [];
  for (const place of places) {
    const digest = entry.shards[place]!;
    if (digest === null) {
      held.set(place, []);
      continue;
    }
    const piece = bytes.get(digest);
    if (!piece) {
      missing.push(digest);
      continue;
    }
    const parsed = parseShard(piece, { digest, set, bits: entry.bits, shard: place });
    if (!parsed.ok) return { stop: { status: 'damaged', digest, failure: parsed } as EligibilityMerge };
    held.set(place, parsed.value.members);
  }
  if (missing.length) return { stop: { status: 'needs_shards', digests: missing } as EligibilityMerge };
  return { held };
}

/** Additions grouped by their place at the base width. */
function groupByPlace(set: SetName, additions: readonly string[], bits: number): Map<number, string[]> {
  const groups = new Map<number, string[]>();
  for (const member of additions) {
    const place = shardNumber(set, member, bits);
    const group = groups.get(place);
    if (group) group.push(member);
    else groups.set(place, [member]);
  }
  return groups;
}

/** True when the base width still holds after the additions: condition 1 and every changed shard's size. */
function widthHolds(set: SetName, bits: number, count: number, changed: Map<number, string[]>): boolean {
  if (!meetsTarget(count, bits)) return false;
  for (const [place, members] of changed) {
    const chars = members.reduce((sum, member) => sum + member.length, 0);
    if (shardByteLength(set, bits, place, chars, members.length) > ELIGIBILITY_LIMITS.shardMaxBytes) return false;
  }
  return true;
}

/** A split: the whole set is read (every shard) and built again by the layout rule. */
function rebuildSet(set: SetName, entry: EligibilitySetEntry, added: readonly string[], bytes: ShardBytes) {
  const allPlaces = entry.shards.flatMap((digest, place) => (digest === null ? [] : [place]));
  const read = readPlaces(set, entry, allPlaces, bytes);
  if (read.stop) return { kind: 'stop', result: read.stop } satisfies SetMerge;
  const members = sortedUnique([...[...read.held.values()].flat(), ...added]);
  const built = buildSet(set, members);
  if (!built) {
    const message = `set ${set} of ${members.length} members fits no layout up to 13 bits`;
    return { kind: 'stop', result: { status: 'overflow', diagnostics: [overflow(set, message)] } } satisfies SetMerge;
  }
  return { kind: 'built', entry: built.entry, shards: built.shards, members } satisfies SetMerge;
}

/** Merges one set: reads the touched places, keeps the width when it holds, otherwise splits. */
function mergeSet(set: SetName, entry: EligibilitySetEntry, additions: string[], bytes: ShardBytes): SetMerge {
  if (additions.length === 0) return { kind: 'same' };
  const groups = groupByPlace(set, additions, entry.bits);
  const read = readPlaces(set, entry, groups.keys(), bytes);
  if (read.stop) return { kind: 'stop', result: read.stop };
  const changed = new Map<number, string[]>();
  let added = 0;
  for (const [place, members] of groups) {
    const held = read.held.get(place)!;
    const heldSet = new Set(held);
    const fresh = members.filter((member) => !heldSet.has(member));
    if (fresh.length === 0) continue;
    changed.set(place, sortedUnique([...held, ...fresh]));
    added += fresh.length;
  }
  if (changed.size === 0) return { kind: 'same' };
  const count = entry.count + added;
  // A count the parser accepts but no set can have (beyond safe integers) is recounted from the shards.
  const countable = Number.isSafeInteger(count);
  if (!countable || !widthHolds(set, entry.bits, count, changed)) return rebuildSet(set, entry, additions, bytes);
  const shards: StoredPiece[] = [];
  const places = [...entry.shards];
  for (const [place, members] of changed) {
    const piece = shardPiece(set, entry.bits, place, members);
    places[place] = piece.digest;
    shards.push(piece);
  }
  const touched = [...changed.values()].flat();
  return { kind: 'built', entry: { count, bits: entry.bits, shards: places }, shards, members: touched };
}

/** The additions of one set, read once: an array (a retry after `needs_shards` reads it again) or none. */
function additionsOf(additions: EligibilityAdditions, name: SetName): readonly string[] {
  const members: unknown = additions[name];
  if (members === undefined) return [];
  if (!Array.isArray(members)) throw new TypeError('eligibility: additions must be arrays');
  return members;
}

/** The warning of a set the merge did not change: its width only, read from the root (no shard is read). */
function widthWarning(name: SetName, entry: EligibilitySetEntry): EligibilityDiagnostic | null {
  return entry.bits === ELIGIBILITY_LIMITS.maxBits ? nearLimitWarning(name, entry, []) : null;
}

/**
 * Merges new members into a parsed base root. `shards` holds the bytes the caller has loaded, by digest; each
 * is parsed again for the place it is used at. Additions of a set the channel does not have are refused.
 */
export function mergeEligibilityIndex(input: {
  base: EligibilityRoot;
  additions: EligibilityAdditions;
  shards?: ShardBytes;
}): EligibilityMerge {
  const { base, additions } = input;
  const bytes = input.shards ?? new Map<string, Uint8Array>();
  const names = CHANNEL_SETS[base.channel];
  const unknown = Object.keys(additions).filter((name) => !(names as readonly string[]).includes(name));
  if (unknown.length) throw new TypeError(`eligibility: channel ${base.channel} has no set ${unknown.join(', ')}`);
  const sets: Record<string, EligibilitySetEntry> = {};
  const shards: StoredPiece[] = [];
  const warnings: EligibilityDiagnostic[] = [];
  const needed: Digest[] = [];
  let changed = false;
  for (const name of names) {
    const entry = base.sets[name]!;
    const merged = mergeSet(name, entry, canonicalMembers(name, additionsOf(additions, name)), bytes);
    if (merged.kind === 'stop' && merged.result.status === 'needs_shards') needed.push(...merged.result.digests);
    else if (merged.kind === 'stop') return merged.result;
    sets[name] = merged.kind === 'built' ? merged.entry : entry;
    const warning =
      merged.kind === 'built' ? nearLimitWarning(name, merged.entry, merged.members) : widthWarning(name, entry);
    if (warning) warnings.push(warning);
    if (merged.kind !== 'built') continue;
    changed = true;
    shards.push(...merged.shards);
  }
  if (needed.length) return { status: 'needs_shards', digests: sortedUnique(needed) as Digest[] };
  const result = finishIndex(base.site, base.channel, sets, shards, warnings);
  if (!changed && result.status === 'indexed') return { status: 'unchanged', root: result.root, warnings };
  return result;
}
