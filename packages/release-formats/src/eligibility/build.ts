// The canonical build of an eligibility index from whole sets, and the head record.
// Never partial: a set that does not fit gives an overflow result with no root and no shard.
import { canonicalBytes, digestBytes } from '@foliwake/versioned-repository/canonical';

import {
  CHANNEL_SETS,
  ELIGIBILITY_LIMITS,
  HEAD_SCHEMA,
  ROOT_SCHEMA,
  SITE_RELEASE_PATTERN,
  type Channel,
  type Digest,
  type EligibilityRoot,
  type EligibilitySetEntry,
  type SetName,
  type StoredPiece,
  isChannel,
  isDigest,
  isMemberOf,
  isValidEpoch,
  sortedUnique,
} from './format.js';
import { buildSet, chooseBits, largestShardAtMaxBits } from './layout.js';

/** A condition the caller reports: an overflow (no root is written) or a set close to its limit. */
export interface EligibilityDiagnostic {
  code: 'ELIGIBILITY_INDEX_OVERFLOW' | 'ELIGIBILITY_INDEX_NEAR_LIMIT';
  set: SetName | null;
  message: string;
}

/**
 * The result of a build or a merge. `indexed`: write `shards` (new objects only) and then `root`,
 * create-only, and name `root.digest` in the field. `overflow`: write nothing and name no root.
 */
export type EligibilityBuild =
  | { status: 'indexed'; root: StoredPiece; shards: StoredPiece[]; warnings: EligibilityDiagnostic[] }
  | { status: 'overflow'; diagnostics: EligibilityDiagnostic[] };

export type EligibilitySetsInput = Partial<Record<SetName, Iterable<string>>>;

/**
 * The additions of a merge: arrays, because a merge may be called again with the same input after it asked
 * for shards, and an iterator would be empty by then.
 */
export type EligibilityAdditions = Partial<Record<SetName, readonly string[]>>;

/** Members of one set, checked and in canonical order. A member of another shape is a caller error. */
export function canonicalMembers(set: SetName, members: Iterable<string>): string[] {
  const sorted = sortedUnique(members);
  const bad = sorted.find((member) => !isMemberOf(set, member));
  if (bad !== undefined) throw new TypeError(`eligibility: not a member of set ${set}: ${JSON.stringify(bad)}`);
  return sorted;
}

/** The site and channel of a root and a head record (a shard carries neither: its root binds it). */
export function checkSiteAndChannel(site: unknown, channel: unknown): asserts channel is Channel {
  if (typeof site !== 'string' || site === '') throw new TypeError('eligibility: site must be a non-empty string');
  if (!isChannel(channel)) throw new TypeError(`eligibility: unknown channel ${JSON.stringify(channel)}`);
}

/** The root of a channel's sets, as a stored piece. */
export function rootPiece(site: string, channel: Channel, sets: Record<string, EligibilitySetEntry>): StoredPiece {
  const root: EligibilityRoot = { schema: ROOT_SCHEMA, site, channel, sets };
  const bytes = canonicalBytes(root);
  return { digest: digestBytes(bytes) as Digest, bytes };
}

export const overflow = (set: SetName | null, message: string): EligibilityDiagnostic => ({
  code: 'ELIGIBILITY_INDEX_OVERFLOW',
  set,
  message,
});

/**
 * Near-limit warning: the set is at the deepest width, or its largest shard there passes half its ceiling.
 * Complete when `members` is the whole set (a build, `eligibilityWarnings`). A merge passes the members of the
 * places it changed only, so its warning covers the width and those places: an inherited shard is not read.
 */
export function nearLimitWarning(set: SetName, entry: EligibilitySetEntry, members: readonly string[]) {
  const { maxBits, shardMaxBytes } = ELIGIBILITY_LIMITS;
  const atMaxBits = entry.bits === maxBits;
  const largest = largestShardAtMaxBits(set, members);
  if (!atMaxBits && largest <= shardMaxBytes / 2) return null;
  const why = atMaxBits ? `is at ${maxBits} bits` : `has a shard of ${largest} bytes at ${maxBits} bits`;
  return { code: 'ELIGIBILITY_INDEX_NEAR_LIMIT', set, message: `set ${set} ${why}` } satisfies EligibilityDiagnostic;
}

/** Puts built sets into a root, or reports the root as overflow when it passes its own ceiling. */
export function finishIndex(
  site: string,
  channel: Channel,
  sets: Record<string, EligibilitySetEntry>,
  shards: StoredPiece[],
  warnings: EligibilityDiagnostic[],
): EligibilityBuild {
  const root = rootPiece(site, channel, sets);
  if (root.bytes.length > ELIGIBILITY_LIMITS.rootMaxBytes) {
    const message = `root of ${root.bytes.length} bytes passes ${ELIGIBILITY_LIMITS.rootMaxBytes}`;
    return { status: 'overflow', diagnostics: [overflow(null, message)] };
  }
  return { status: 'indexed', root, shards, warnings };
}

function checkSetNames(channel: Channel, sets: EligibilitySetsInput): void {
  const expected = CHANNEL_SETS[channel];
  const given = Object.keys(sets);
  const unknown = given.filter((name) => !(expected as readonly string[]).includes(name));
  const missing = expected.filter((name) => sets[name] === undefined || sets[name] === null);
  if (unknown.length || missing.length) {
    throw new TypeError(`eligibility: channel ${channel} has exactly the sets ${expected.join(', ')}`);
  }
}

/**
 * Builds the canonical index of whole sets. Every set of the channel must be given (an empty one as `[]`).
 * The same sets give the same bytes, whatever the order or repetition of their members.
 */
export function buildEligibilityIndex(input: { site: string; channel: Channel; sets: EligibilitySetsInput }) {
  const { site, channel, sets } = input;
  checkSiteAndChannel(site, channel);
  checkSetNames(channel, sets);
  const entries: Record<string, EligibilitySetEntry> = {};
  const shards: StoredPiece[] = [];
  const warnings: EligibilityDiagnostic[] = [];
  const overflows: EligibilityDiagnostic[] = [];
  for (const name of CHANNEL_SETS[channel]) {
    const members = canonicalMembers(name, sets[name]!);
    const built = buildSet(name, members);
    if (!built) {
      overflows.push(overflow(name, `set ${name} of ${members.length} members fits no layout up to 13 bits`));
      continue;
    }
    entries[name] = built.entry;
    shards.push(...built.shards);
    const warning = nearLimitWarning(name, built.entry, members);
    if (warning) warnings.push(warning);
  }
  if (overflows.length) return { status: 'overflow', diagnostics: overflows } satisfies EligibilityBuild;
  return finishIndex(site, channel, entries, shards, warnings);
}

/** The complete near-limit warnings of whole sets, for a caller that holds them (status, backfill, verify). */
export function eligibilityWarnings(sets: EligibilitySetsInput): EligibilityDiagnostic[] {
  const warnings: EligibilityDiagnostic[] = [];
  for (const [name, input] of Object.entries(sets) as [SetName, Iterable<string>][]) {
    const members = canonicalMembers(name, input);
    const bits = chooseBits(name, members);
    if (bits === null) continue;
    const warning = nearLimitWarning(name, { count: members.length, bits, shards: [] }, members);
    if (warning) warnings.push(warning);
  }
  return warnings;
}

/** The layout width of a set by the layout rule, after sorting and removing duplicates; `null`: overflow. */
export function layoutBits(set: SetName, members: Iterable<string>): number | null {
  return chooseBits(set, canonicalMembers(set, members));
}

/** The bytes of a head record. Its key is `eligibility/heads/<site release>.json`. */
export function buildHeadRecord(input: {
  site: string;
  channel: Channel;
  siteRelease: string;
  root: Digest;
  epoch: number;
}): Uint8Array {
  const { site, channel, siteRelease, root, epoch } = input;
  checkSiteAndChannel(site, channel);
  if (typeof siteRelease !== 'string' || !SITE_RELEASE_PATTERN.test(siteRelease))
    throw new TypeError('eligibility: not a site release id');
  if (!isDigest(root)) throw new TypeError('eligibility: root must be sha256:<64 hex>');
  if (!isValidEpoch(epoch)) throw new TypeError('eligibility: epoch must be a non-negative safe integer');
  const record = { schema: HEAD_SCHEMA, site, channel, site_release: siteRelease, root, epoch };
  const bytes = canonicalBytes(record);
  if (bytes.length > ELIGIBILITY_LIMITS.headMaxBytes) throw new RangeError('eligibility: head record over 4 KiB');
  return bytes;
}
