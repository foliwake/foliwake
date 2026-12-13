// `foliwake eligibility verify` (eligibility index design §10.2): an independent check of the head's index. It
// reads the complete history (chain.ts, none of the publisher's code), then the head's root and every shard it
// names through the strict parser, and compares the members with the expected sets; then the counts, the
// layout and, last, that the canonical root of the expected sets is the head's root. Comparing digests alone
// would pass a root whose shard is missing: every piece is read. Writes nothing.
import {
  type Channel,
  type Digest,
  type EligibilityRoot,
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
} from '@foliwake/release-formats/eligibility';

import { type ChainRead, type ChainSets, IncompleteHistory, readChain, setsAsArrays } from './chain.js';
import { pieceLimit, readBounded } from '../publish/eligibility-reads.js';
import {
  type SiteReleaseId,
  type SiteReleaseRecord,
  channelPrefix,
  refKey,
  siteReleaseKey,
} from '../publish/records.js';
import type { Store } from '../store/types.js';

/** Members listed per difference, at most; the counts are always whole. */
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
}

const problem = (code: string, message: string): VerifyProblem => ({ code, message });

async function readJson(store: Store, key: string): Promise<unknown | null> {
  const got = await store.get(key);
  return got.status === 'ok' ? (JSON.parse(got.body.toString('utf8')) as unknown) : null;
}

/** The root the head names: its field's, else its head record's; null with a problem when there is none. */
async function rootOfHead(request: VerifyRequest, id: SiteReleaseId, record: SiteReleaseRecord, report: VerifyReport) {
  if (Object.hasOwn(record, 'eligibility')) {
    const field = parseEligibilityField(record.eligibility);
    if (!field.ok) return void report.problems.push(problem('ELIGIBILITY_FIELD_MALFORMED', field.message));
    if (field.value.root) return void Object.assign(report, { root: field.value.root, source: 'field' });
  }
  const key = eligibilityHeadKey(request.channel, id);
  const read = await readBounded(request.store, key, pieceLimit(ELIGIBILITY_LIMITS.headMaxBytes));
  if (read.status !== 'ok') {
    return void report.problems.push(problem('ELIGIBILITY_NOT_INDEXED', `${id} names no root and has no head record`));
  }
  const head = parseHeadRecord(read.bytes, { site: request.site, channel: request.channel, siteRelease: id });
  if (!head.ok) return void report.problems.push(problem('ELIGIBILITY_HEAD_DAMAGED', `${key}: ${head.message}`));
  Object.assign(report, { root: head.value.root, source: 'head_record' });
}

/** Reads the root and every shard it names; returns the members per set, or null where a piece failed. */
async function readIndex(request: VerifyRequest, digest: Digest, report: VerifyReport) {
  const { store, site, channel } = request;
  const rootRead = await readBounded(
    store,
    eligibilityPieceKey(channel, digest),
    pieceLimit(ELIGIBILITY_LIMITS.rootMaxBytes),
  );
  const parsed = rootRead.status === 'ok' ? parseRoot(rootRead.bytes, { digest, site, channel }) : null;
  if (!parsed?.ok) {
    const why = parsed ? parsed.message : rootRead.status;
    report.problems.push(problem('ELIGIBILITY_ROOT_DAMAGED', `root ${digest}: ${why}`));
    return null;
  }
  const members = new Map<string, string[] | null>();
  for (const [set, entry] of Object.entries(parsed.value.sets)) {
    members.set(set, await readSetMembers(request, set as SetName, entry, report));
  }
  return { root: parsed.value, members };
}

async function readSetMembers(
  request: VerifyRequest,
  set: SetName,
  entry: EligibilityRoot['sets'][SetName] & object,
  report: VerifyReport,
): Promise<string[] | null> {
  const members: string[] = [];
  let whole = true;
  for (const [shard, digest] of entry.shards.entries()) {
    if (digest === null) continue;
    const key = eligibilityPieceKey(request.channel, digest);
    const read = await readBounded(request.store, key, pieceLimit(ELIGIBILITY_LIMITS.shardMaxBytes));
    const parsed = read.status === 'ok' ? parseShard(read.bytes, { digest, set, bits: entry.bits, shard }) : null;
    if (parsed?.ok) {
      members.push(...parsed.value.members);
      continue;
    }
    whole = false;
    const why = parsed ? parsed.message : read.status;
    report.problems.push(problem('ELIGIBILITY_SHARD_DAMAGED', `set ${set}, shard ${shard} (${digest}): ${why}`));
  }
  return whole ? members : null;
}

function difference(set: string, actual: readonly string[], expected: Set<string>): SetDifference | null {
  const held = new Set(actual);
  const extra = actual.filter((member) => !expected.has(member));
  const missing = [...expected].filter((member) => !held.has(member)).sort();
  if (extra.length === 0 && missing.length === 0) return null;
  const listed = (list: string[]) => ({ count: list.length, first: list.slice(0, LISTED) });
  return { set, extra: listed(extra), missing: listed(missing) };
}

/** Members, counts and layout of every set against the history's. */
function compareSets(
  index: NonNullable<Awaited<ReturnType<typeof readIndex>>>,
  expected: ChainSets,
  report: VerifyReport,
) {
  for (const [set, entry] of Object.entries(index.root.sets) as [SetName, { count: number; bits: number }][]) {
    const actual = index.members.get(set);
    const wanted = expected[set] ?? new Set<string>();
    const found = actual ? difference(set, actual, wanted) : null;
    if (found) report.differences.push(found);
    if (actual && entry.count !== actual.length) {
      report.problems.push(
        problem('ELIGIBILITY_COUNT_WRONG', `set ${set}: count ${entry.count}, ${actual.length} members`),
      );
    }
    const bits = layoutBits(set, wanted);
    if (bits !== null && entry.bits !== bits) {
      report.problems.push(
        problem('ELIGIBILITY_LAYOUT_WRONG', `set ${set}: ${entry.bits} bits, the rule gives ${bits}`),
      );
    }
  }
}

/** Last: the canonical root of the expected sets must be the head's root. */
function compareCanonical(request: VerifyRequest, chain: ChainRead, root: Digest, report: VerifyReport) {
  const built = buildEligibilityIndex({ site: request.site, channel: request.channel, sets: setsAsArrays(chain.sets) });
  if (built.status === 'overflow') {
    report.problems.push(problem('ELIGIBILITY_INDEX_OVERFLOW', 'the history fits no layout of format 1'));
  } else if (built.root.digest !== root) {
    report.problems.push(problem('ELIGIBILITY_NOT_CANONICAL', `the canonical root is ${built.root.digest}`));
  }
}

/** The head of the channel and its record, or null when the channel has no reference. */
async function readHead(request: VerifyRequest) {
  const ref = await readJson(request.store, refKey(request.channel));
  const id = (ref as { site_release?: unknown } | null)?.site_release;
  if (typeof id !== 'string') return null;
  const key = siteReleaseKey(id as SiteReleaseId, channelPrefix(request.channel));
  const record = (await readJson(request.store, key)) as SiteReleaseRecord | null;
  if (!record) throw new IncompleteHistory(`${key} is missing`);
  return { id: id as SiteReleaseId, record };
}

/** Verifies the head's index of one channel against its complete history. */
export async function verifyEligibility(request: VerifyRequest): Promise<VerifyReport> {
  const report: VerifyReport = {
    ...{ channel: request.channel, head: null, releases: 0, root: null, source: null },
    ...{ differences: [], problems: [], ok: false },
  };
  try {
    const head = await readHead(request);
    if (!head) return { ...report, ok: true };
    report.head = head.id;
    const chain = await readChain(request.store, request.channel, head.id);
    report.releases = chain.releases.length;
    await rootOfHead(request, head.id, head.record, report);
    const index = report.root ? await readIndex(request, report.root, report) : null;
    if (index) compareSets(index, chain.sets, report);
    if (report.root) compareCanonical(request, chain, report.root, report);
  } catch (error) {
    if (!(error instanceof IncompleteHistory)) throw error;
    report.problems.push(problem('ELIGIBILITY_HISTORY_INCOMPLETE', error.message));
  }
  report.ok = report.problems.length === 0 && report.differences.length === 0;
  return report;
}

/** The report as lines for a terminal: the verdict, then every problem and difference. */
export function verifyLines(report: VerifyReport): string[] {
  if (report.head === null) return [`No ${report.channel} release: nothing to verify.`];
  const where = `${report.channel} ${report.head} (${report.releases} release(s) read)`;
  const lines = [
    report.ok ? `The index of ${where} is correct: ${report.root}.` : `The index of ${where} is NOT correct.`,
  ];
  for (const item of report.problems) lines.push(`  ${item.code}: ${item.message}`);
  for (const item of report.differences) {
    const { set, extra, missing } = item;
    if (extra.count)
      lines.push(`  set ${set}: ${extra.count} member(s) the history does not list: ${extra.first.join(', ')}`);
    if (missing.count) lines.push(`  set ${set}: ${missing.count} member(s) missing: ${missing.first.join(', ')}`);
  }
  return lines;
}
