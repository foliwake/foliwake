// The inspector's walk of the committed live chain: is `target` a published version of the site, and what are its
// neighbours? One request, one walk from the live head pinned for it, downward, reading at most the history share of
// the request budget. The walk keeps nothing between requests: every answer is proven by this request's own reads,
// and a late read after the answer can change nothing shared. One step of the chain is the history's own
// (src/history/chain-record.ts): the link checks, the record read policy and the record validation.
//
// Answers: `current` (the head), `proven` (with its parent and its child, the newer release the walk came from),
// `absent` (only when the walk reached the first release without finding it), `beyond-capacity` (deeper than this
// request's share: a caller with a larger share, the local operator, can go further), `unverified` (the request
// stopped: its deadline, its record budget, its lanes, or a record over its own size ceiling) and `broken` (a
// missing or invalid record, a cycle, a release of another site).
import { HistoryUnavailable, SITE_RELEASE_PATTERN, chainRecordOf, checkChainLink } from '../history/chain-record.js';
import type { SiteReleaseId, SiteReleaseRecord } from '../publish/records.js';
import type { RequestBudget } from './budget.js';
import type { RecordRead } from './record-reads.js';
import { InspectStop, type StopReason } from './stop.js';

/** The record reads the walk needs (the boundary's typed read). */
export interface ChainReads {
  siteRelease(channel: 'live', id: SiteReleaseId): Promise<RecordRead>;
}

export type ChainAnswer =
  | { status: 'current'; record: SiteReleaseRecord; parent: string | null }
  | { status: 'proven'; record: SiteReleaseRecord; parent: string | null; child: string }
  | { status: 'absent' }
  | { status: 'beyond-capacity'; reachedTo: string | null }
  | { status: 'unverified'; reachedTo: string | null; stoppedBy: StopReason }
  | { status: 'broken'; at: string; problem: string };

export interface WalkOptions {
  site: string;
  /** The live head pinned for the request. */
  head: string;
  target: string;
  budget: RequestBudget;
}

/** Where the walk is: the release to read next, and the newer one it came from. */
interface Step {
  id: string;
  child: string | null;
}

/** The request stopped while the walk read: not a fact about the chain. */
class Stopped extends Error {
  constructor(readonly reason: StopReason) {
    super(reason);
  }
}

/** The record of `id`, read through the boundary and checked by the history's rules. */
async function readStep(reads: ChainReads, site: string, id: string): Promise<SiteReleaseRecord> {
  let read: RecordRead;
  try {
    read = await reads.siteRelease('live', id as SiteReleaseId);
  } catch (error) {
    if (error instanceof InspectStop) throw new Stopped(error.reason);
    throw error;
  }
  if (read.status === 'too-large') throw new Stopped('record-bytes');
  if (read.status === 'failed') {
    throw new HistoryUnavailable(`store read failed for ${id}: ${read.message}`, 'store-unreachable');
  }
  if (read.status === 'invalid') throw new HistoryUnavailable(`${id} is not valid JSON`, 'bad-record');
  return chainRecordOf(id, read.status === 'ok' ? read.value : undefined, site);
}

function found(step: Step, record: SiteReleaseRecord): ChainAnswer {
  if (step.child === null) return { status: 'current', record, parent: record.parent };
  return { status: 'proven', record, parent: record.parent, child: step.child };
}

/** How far the walk got: the release it is at, and the last one it read and checked. */
interface Progress {
  at: string;
  reachedTo: string | null;
}

/** Walks down from the head until the target, the first release, the share's end or a problem. */
async function walk(reads: ChainReads, options: WalkOptions, progress: Progress): Promise<ChainAnswer> {
  const walked = new Set<string>();
  let step: Step = { id: options.head, child: null };
  for (;;) {
    progress.at = step.id;
    checkChainLink(step.id, walked);
    if (!options.budget.take('historyRecords')) return { status: 'beyond-capacity', reachedTo: progress.reachedTo };
    const record = await readStep(reads, options.site, step.id);
    progress.reachedTo = step.id;
    if (step.id === options.target) return found(step, record);
    if (record.parent === null) return { status: 'absent' };
    walked.add(step.id);
    step = { id: record.parent, child: step.id };
  }
}

function failed(error: unknown, progress: Progress): ChainAnswer {
  if (error instanceof Stopped) return { status: 'unverified', reachedTo: progress.reachedTo, stoppedBy: error.reason };
  if (error instanceof HistoryUnavailable && error.problem !== 'store-unreachable') {
    return { status: 'broken', at: progress.at, problem: error.message };
  }
  throw error;
}

/**
 * Proves whether `target` is on the committed live chain whose head is `head`. A store failure is thrown
 * (HistoryUnavailable 'store-unreachable'); everything else is an answer.
 */
export async function walkChain(reads: ChainReads, options: WalkOptions): Promise<ChainAnswer> {
  if (!SITE_RELEASE_PATTERN.test(options.target)) return { status: 'absent' };
  const progress: Progress = { at: options.head, reachedTo: null };
  try {
    return await walk(reads, options, progress);
  } catch (error) {
    return failed(error, progress);
  }
}
