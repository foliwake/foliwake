// `foliwake eligibility verify` (eligibility index design §10.2): an independent check of the head's index. It
// reads the complete history (chain.ts, none of the publisher's code), then the head's root and every shard it
// names through the strict parser, and compares the members with the expected sets; then the counts, the
// layout, the epoch and, last, that the canonical root of the expected sets is the head's root. Comparing digests
// alone would pass a root whose shard is missing: every piece is read. A damaged shard does not hide what the
// readable ones prove. Writes nothing.
import {
  type Channel,
  type Digest,
  type EligibilitySetEntry,
  type SetName,
  ELIGIBILITY_LIMITS,
  buildEligibilityIndex,
  eligibilityHeadKey,
  eligibilityPieceKey,
  layoutBits,
  parseEligibilityField,
  parseHeadRecord,
  parseRoot,
  parseShard,
  shardNumber,
} from '@foliwake/release-formats/eligibility';

import { type ChainRead, IncompleteHistory, readChain, readRefHead, setsAsArrays } from './chain.js';
import { pieceLimit, readBounded } from '../publish/eligibility-reads.js';
import type { SiteReleaseId, SiteReleaseRecord } from '../publish/records.js';
import type { Store } from '../store/types.js';

/** Members listed per difference, at most; the counts are always whole for the shards that could be read. */
const LISTED = 20;

export interface VerifyProblem {
  code: string;
  message: string;
}

export interface SetDifference {
  set: string;
  /** Members the index has and the history does not: a wrong positive (the dangerous kind). */
  extra: { count: number; first: string[] };
  /** Members the history has and the index does not: a wrong negative. */
  missing: { count: number; first: string[] };
  /** True when a shard of the set could not be read: `missing` covers the readable shards only. */
  partial: boolean;
}

export interface VerifyReport {
  channel: Channel;
  head: SiteReleaseId | null;
  releases: number;
  root: Digest | null;
  /** Where the root came from: the head's field, or its head record (backfill). */
  source: 'field' | 'head_record' | null;
  differences: SetDifference[];
  problems: VerifyProblem[];
  ok: boolean;
}

export interface VerifyRequest {
  store: Store;
  site: string;
  channel: Channel;
  /** The store's own binding names this site (legacy reference names are then accepted, see readRefHead). */
  boundToSite?: boolean;
}

/** The members of one set that could be read, and the shard places that could not. */
interface SetRead {
  entry: EligibilitySetEntry;
  members: string[];
  unreadable: Set<number>;
}

const problem = (code: string, message: string): VerifyProblem => ({ code, message });

/** The head record of a head without a root in its field; its epoch must be the rootless field's, if any. */
async function headRecordRoot(
  request: VerifyRequest,
  id: SiteReleaseId,
  fieldEpoch: number | null,
  report: VerifyReport,
): Promise<number | undefined> {
  const key = eligibilityHeadKey(request.channel, id);
  const read = await readBounded(request.store, key, pieceLimit(ELIGIBILITY_LIMITS.headMaxBytes));
  if (read.status === 'missing') {
    report.problems.push(problem('ELIGIBILITY_NOT_INDEXED', `${id} names no root and has no head record`));
    return undefined;
  }
  if (read.status !== 'ok') {
    report.problems.push(problem('ELIGIBILITY_HEAD_DAMAGED', `${key} cannot be read: ${read.status}`));
    return undefined;
  }
  const head = parseHeadRecord(read.bytes, { site: request.site, channel: request.channel, siteRelease: id });
  if (!head.ok) {
    report.problems.push(problem('ELIGIBILITY_HEAD_DAMAGED', `${key}: ${head.message}`));
    return undefined;
  }
  if (fieldEpoch !== null && head.value.epoch !== fieldEpoch) {
    const message = `${key} has epoch ${head.value.epoch}, the release's field ${fieldEpoch}: publishers refuse it`;
    report.problems.push(problem('ELIGIBILITY_HEAD_EPOCH', message));
  }
  Object.assign(report, { root: head.value.root, source: 'head_record' });
  return head.value.epoch;
}

/** The root the head names (its field's, else its head record's) and the epoch it carries; problems otherwise. */
async function rootOfHead(request: VerifyRequest, id: SiteReleaseId, record: SiteReleaseRecord, report: VerifyReport) {
  if (!Object.hasOwn(record, 'eligibility')) return headRecordRoot(request, id, null, report);
  const field = parseEligibilityField(record.eligibility);
  if (!field.ok) {
    report.problems.push(problem('ELIGIBILITY_FIELD_MALFORMED', field.message));
    return undefined;
  }
  if (!field.value.root) return headRecordRoot(request, id, field.value.epoch, report);
  Object.assign(report, { root: field.value.root, source: 'field' });
  return field.value.epoch;
}

/** Reads the root and every shard it names, keeping what each readable shard holds. */
async function readIndex(request: VerifyRequest, digest: Digest, report: VerifyReport) {
  const { store, site, channel } = request;
  const key = eligibilityPieceKey(channel, digest);
  const rootRead = await readBounded(store, key, pieceLimit(ELIGIBILITY_LIMITS.rootMaxBytes));
  const parsed = rootRead.status === 'ok' ? parseRoot(rootRead.bytes, { digest, site, channel }) : null;
  if (!parsed?.ok) {
    const why = parsed ? parsed.message : rootRead.status;
    report.problems.push(problem('ELIGIBILITY_ROOT_DAMAGED', `root ${digest}: ${why}`));
    return null;
  }
  const sets = new Map<SetName, SetRead>();
  for (const [set, entry] of Object.entries(parsed.value.sets) as [SetName, EligibilitySetEntry][]) {
    sets.set(set, await readSet(request, set, entry, report));
  }
  return sets;
}

async function readSet(request: VerifyRequest, set: SetName, entry: EligibilitySetEntry, report: VerifyReport) {
  const read: SetRead = { entry, members: [], unreadable: new Set() };
  for (const [shard, digest] of entry.shards.entries()) {
    if (digest === null) continue;
    const key = eligibilityPieceKey(request.channel, digest);
    const bytes = await readBounded(request.store, key, pieceLimit(ELIGIBILITY_LIMITS.shardMaxBytes));
    const parsed = bytes.status === 'ok' ? parseShard(bytes.bytes, { digest, set, bits: entry.bits, shard }) : null;
    if (parsed?.ok) {
      for (const member of parsed.value.members) read.members.push(member);
      continue;
    }
    read.unreadable.add(shard);
    const why = parsed ? parsed.message : bytes.status;
    report.problems.push(problem('ELIGIBILITY_SHARD_DAMAGED', `set ${set}, shard ${shard} (${digest}): ${why}`));
  }
  return read;
}

/** Extra members (any readable one the history lacks) and missing ones (in readable places only). */
function difference(set: SetName, read: SetRead, expected: Set<string>): SetDifference | null {
  const held = new Set(read.members);
  const readable = (member: string) => !read.unreadable.has(shardNumber(set, member, read.entry.bits));
  const extra = read.members.filter((member) => !expected.has(member));
  const missing = [...expected].filter((member) => readable(member) && !held.has(member)).sort();
  if (extra.length === 0 && missing.length === 0) return null;
  const listed = (list: string[]) => ({ count: list.length, first: list.slice(0, LISTED) });
  return { set, extra: listed(extra), missing: listed(missing), partial: read.unreadable.size > 0 };
}

/** Members, counts and layout of every set against the history's. */
function compareSets(sets: Map<SetName, SetRead>, chain: ChainRead, report: VerifyReport) {
  for (const [set, read] of sets) {
    const wanted = chain.sets[set] ?? new Set<string>();
    const found = difference(set, read, wanted);
    if (found) report.differences.push(found);
    if (read.unreadable.size === 0 && read.entry.count !== read.members.length) {
      const message = `set ${set}: count ${read.entry.count}, ${read.members.length} members`;
      report.problems.push(problem('ELIGIBILITY_COUNT_WRONG', message));
    }
    const bits = layoutBits(set, wanted);
    if (bits !== null && read.entry.bits !== bits) {
      const message = `set ${set}: ${read.entry.bits} bits, the rule gives ${bits}`;
      report.problems.push(problem('ELIGIBILITY_LAYOUT_WRONG', message));
    }
  }
}

/** The epoch the head carries must be the highest any field on its chain carries. */
function compareEpoch(epoch: number, chain: ChainRead, report: VerifyReport): void {
  if (chain.malformed.length) {
    const message = `releases with a malformed eligibility field: ${chain.malformed.join(', ')}`;
    report.problems.push(problem('ELIGIBILITY_FIELD_MALFORMED', message));
  }
  if (epoch !== chain.epoch) {
    const message = `epoch ${epoch}, the history's highest is ${chain.epoch}`;
    report.problems.push(problem('ELIGIBILITY_EPOCH_WRONG', message));
  }
}

/** Last: the canonical root of the expected sets must be the head's root. */
function compareCanonical(request: VerifyRequest, chain: ChainRead, root: Digest, report: VerifyReport) {
  const { site, channel } = request;
  const built = buildEligibilityIndex({ site, channel, sets: setsAsArrays(chain.sets) });
  if (built.status === 'overflow') {
    report.problems.push(problem('ELIGIBILITY_INDEX_OVERFLOW', 'the history fits no layout of format 1'));
  } else if (built.root.digest !== root) {
    report.problems.push(problem('ELIGIBILITY_NOT_CANONICAL', `the canonical root is ${built.root.digest}`));
  }
}

async function verifyHead(request: VerifyRequest, report: VerifyReport): Promise<void> {
  const head = await readRefHead(request.store, request.site, request.channel, request.boundToSite);
  if (!head) return;
  report.head = head.id;
  const chain = await readChain(request.store, request.channel, head.id, null, head);
  report.releases = chain.releases.length;
  const epoch = await rootOfHead(request, head.id, head.record, report);
  if (!report.root || epoch === undefined) return;
  compareEpoch(epoch, chain, report);
  const sets = await readIndex(request, report.root, report);
  if (sets) compareSets(sets, chain, report);
  compareCanonical(request, chain, report.root, report);
}

/** Verifies the head's index of one channel against its complete history. */
export async function verifyEligibility(request: VerifyRequest): Promise<VerifyReport> {
  const report: VerifyReport = {
    ...{ channel: request.channel, head: null, releases: 0, root: null, source: null },
    ...{ differences: [], problems: [], ok: false },
  };
  try {
    await verifyHead(request, report);
  } catch (error) {
    if (!(error instanceof IncompleteHistory)) throw error;
    report.problems.push(problem('ELIGIBILITY_HISTORY_INCOMPLETE', error.message));
  }
  report.ok = report.problems.length === 0 && report.differences.length === 0;
  return report;
}

function differenceLines({ set, extra, missing, partial }: SetDifference): string[] {
  const lines: string[] = [];
  const scope = partial ? ' (readable shards only)' : '';
  if (extra.count)
    lines.push(`  set ${set}: ${extra.count} member(s) the history does not list: ${extra.first.join(', ')}`);
  if (missing.count)
    lines.push(`  set ${set}: ${missing.count} member(s) missing${scope}: ${missing.first.join(', ')}`);
  return lines;
}

/** The report as lines for a terminal: the verdict, then every problem and difference. */
export function verifyLines(report: VerifyReport): string[] {
  if (report.head === null && report.ok) return [`No ${report.channel} release: nothing to verify.`];
  const where = `${report.channel} ${report.head ?? '(head unreadable)'} (${report.releases} release(s) read)`;
  const verdict = report.ok
    ? `The index of ${where} is correct: ${report.root}.`
    : `The index of ${where} is NOT correct.`;
  const lines = [verdict];
  for (const item of report.problems) lines.push(`  ${item.code}: ${item.message}`);
  for (const item of report.differences) lines.push(...differenceLines(item));
  return lines;
}
