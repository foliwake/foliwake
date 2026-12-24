// The inspector's bounded walk of the committed live chain: is `target` a published version of the site, and what
// are its neighbours? Every record read is charged to the history share of the request budget; the cache
// (chain-cache.ts) makes most answers free. One step of the chain is the history's own (src/history/chain-record.ts).
//
// A target is proven when it is the pinned head, is cached, is the parent of a cached release (stepping back), is the
// child a cached release names (stepping forward), or is reached by extending the head segment downward. Only a walk
// that reaches the first release without finding it answers `absent`. A share that runs out answers `unverified`
// (the caller may continue); a full segment answers `beyond-capacity`; a missing or bad record answers `broken`.
import { HistoryUnavailable, SITE_RELEASE_PATTERN, chainRecordOf, checkChainLink } from '../history/chain-record.js';
import type { SiteReleaseId, SiteReleaseRecord } from '../publish/records.js';
import type { RecordRead } from './record-reads.js';
import type { RequestBudget } from './budget.js';
import type { ChainCache, ChainLink, ChildLink } from './chain-cache.js';
import { InspectStop, type StopReason } from './stop.js';

/** The record reads the walk needs (the boundary's typed read). */
export interface ChainReads {
  siteRelease(channel: 'live', id: SiteReleaseId): Promise<RecordRead>;
}

export type ChainAnswer =
  | { status: 'current'; record: SiteReleaseRecord; parent: string | null }
  | { status: 'proven'; record: SiteReleaseRecord; parent: string | null; child: ChildLink }
  | { status: 'absent' }
  | { status: 'unverified'; reachedTo: string | null; stoppedBy: StopReason }
  | { status: 'beyond-capacity' }
  | { status: 'broken'; at: string; problem: string };

export interface WalkOptions {
  site: string;
  /** The live head pinned for the request. */
  head: string;
  target: string;
  budget: RequestBudget;
  cache: ChainCache;
}

interface Walk extends WalkOptions {
  reads: ChainReads;
}

/** The walk ran out of its share, or the request stopped. */
class OutOfShare extends Error {
  constructor(readonly reason: StopReason) {
    super(reason);
  }
}

/** The record of `id` as the history reads it; charged to the history share first. */
async function readLink(walk: Walk, id: string): Promise<SiteReleaseRecord> {
  if (!walk.budget.take('historyRecords')) throw new OutOfShare(walk.budget.stopOf('historyRecords'));
  let read: RecordRead;
  try {
    read = await walk.reads.siteRelease('live', id as SiteReleaseId);
  } catch (error) {
    if (error instanceof InspectStop) throw new OutOfShare(error.reason);
    throw error;
  }
  if (read.status === 'failed') {
    throw new HistoryUnavailable(`store read failed for ${id}: ${read.message}`, 'store-unreachable');
  }
  if (read.status === 'invalid' || read.status === 'too-large') {
    throw new HistoryUnavailable(`site release ${id} is not a site-release record`, 'bad-record');
  }
  return chainRecordOf(id, read.status === 'ok' ? read.value : undefined, walk.site);
}

const linkOf = (id: string, record: SiteReleaseRecord, child: ChildLink): ChainLink => ({ id, record, child });

/**
 * From the new head down until the walk meets the segment or the detached run, reaches the target or the first
 * release. What it read becomes the segment (newest first); a segment it did not meet is detached.
 */
async function walkFromHead(walk: Walk): Promise<string[]> {
  const { cache } = walk;
  const fresh: string[] = [];
  const walked = new Set<string>();
  let child: string | null = null;
  for (let id: string | null = walk.head; id !== null;) {
    if (connect(cache, fresh, id)) return fresh;
    checkChainLink(id, walked);
    const record = await readLinkOrBreak(walk, fresh, id);
    cache.remember(linkOf(id, record, child));
    fresh.push(id);
    walked.add(id);
    if (id === walk.target) break;
    child = id;
    id = record.parent;
  }
  cache.detachSegment();
  cache.setSegment(fresh);
  return fresh;
}

/** A failed read below the head keeps what was read as the segment (it starts at the head), then fails the walk. */
async function readLinkOrBreak(walk: Walk, fresh: string[], id: string): Promise<SiteReleaseRecord> {
  try {
    return await readLink(walk, id);
  } catch (error) {
    if (fresh.length > 0 && (error instanceof OutOfShare || error instanceof HistoryUnavailable)) {
      walk.cache.detachSegment();
      walk.cache.setSegment(fresh);
      walk.cache.head = walk.head;
    }
    throw error;
  }
}

/** Whether `id` is where the fresh run meets the cached segment or the detached run; if so, they are joined. */
function connect(cache: ChainCache, fresh: string[], id: string): boolean {
  const inSegment = cache.segmentIndex(id);
  if (inSegment >= 0) {
    cache.setSegment([...fresh, ...cache.segment.slice(inSegment)]);
    return true;
  }
  const inDetached = cache.detachedIndex(id);
  if (inDetached < 0) return false;
  cache.toFrontier(cache.segment);
  cache.setSegment(fresh);
  cache.joinDetached(inDetached);
  return true;
}

/** Brings the segment up to the pinned head. */
async function reconcileHead(walk: Walk): Promise<void> {
  const { cache } = walk;
  if (cache.head === walk.head) return;
  if (cache.segment[0] !== walk.head) await walkFromHead(walk);
  cache.head = walk.head;
  cache.broken = null;
}

function answerFor(cache: ChainCache, link: ChainLink, head: string): ChainAnswer {
  const parent = link.record.parent;
  if (link.id === head) return { status: 'current', record: link.record, parent };
  return { status: 'proven', record: link.record, parent, child: link.child };
}

/**
 * Stepping back from a cached release, or forward along a child link it holds: at most one read. A parent of the
 * segment's last release extends the segment while it has room; any other goes to the frontier.
 */
async function provenByNeighbour(walk: Walk): Promise<ChainLink | null> {
  const { cache, target } = walk;
  const child = cache.childOf(target);
  const parent = child ? undefined : cache.parentLinking(target);
  if (!child && !parent) return null;
  const record = await readLink(walk, target);
  if (parent && record.parent !== parent.id) {
    throw new HistoryUnavailable(`site release ${target} does not name ${parent.id} as its parent`, 'bad-record');
  }
  const link = linkOf(target, record, child ? child.id : 'unknown');
  cache.remember(link);
  if (child && child.id === cache.bottom?.id && cache.segmentHasRoom()) cache.appendToSegment(target);
  else cache.addToFrontier(target);
  return link;
}

/** Extends the segment downward until it reaches `target`, the first release, its capacity or the share's end. */
async function extendSegment(walk: Walk): Promise<ChainAnswer> {
  const { cache, target } = walk;
  const walked = new Set(cache.segment);
  for (;;) {
    const bottom = cache.bottom;
    const parent = bottom?.record.parent ?? null;
    if (bottom === undefined || parent === null) return { status: 'absent' };
    if (!cache.segmentHasRoom()) return { status: 'beyond-capacity' };
    await nextBelow(walk, bottom, parent, walked);
    const found = cache.has(target) ? cache.get(target) : undefined;
    if (found) return answerFor(cache, found, walk.head);
  }
}

/** The release below the segment: joined from the cache when it is there, else read. */
async function nextBelow(walk: Walk, bottom: ChainLink, parent: string, walked: Set<string>): Promise<void> {
  const { cache } = walk;
  const detached = cache.detachedIndex(parent);
  if (detached >= 0) cache.joinDetached(detached);
  else if (cache.has(parent)) cache.appendToSegment(parent);
  else {
    checkChainLink(parent, walked);
    const record = await readLink(walk, parent);
    cache.remember(linkOf(parent, record, bottom.id));
    cache.appendToSegment(parent);
  }
  walked.add(parent);
}

async function proveTarget(walk: Walk): Promise<ChainAnswer> {
  await reconcileHead(walk);
  const known = walk.cache.get(walk.target);
  if (known) return answerFor(walk.cache, known, walk.head);
  const neighbour = await provenByNeighbour(walk);
  if (neighbour) return answerFor(walk.cache, neighbour, walk.head);
  if (walk.cache.broken) return { status: 'broken', ...walk.cache.broken };
  return extendSegment(walk);
}

function failedAnswer(walk: Walk, error: unknown): ChainAnswer {
  if (error instanceof OutOfShare) {
    return { status: 'unverified', reachedTo: walk.cache.bottom?.id ?? null, stoppedBy: error.reason };
  }
  if (error instanceof HistoryUnavailable && error.problem !== 'store-unreachable') {
    const at = walk.cache.bottom?.id ?? walk.head;
    if (walk.cache.head === walk.head) walk.cache.broken = { at, problem: error.message };
    return { status: 'broken', at, problem: error.message };
  }
  throw error;
}

/**
 * Proves whether `target` is on the committed live chain whose head is `head`. A store failure is thrown
 * (HistoryUnavailable 'store-unreachable'); everything else is an answer.
 */
export async function walkChain(reads: ChainReads, options: WalkOptions): Promise<ChainAnswer> {
  const walk: Walk = { ...options, reads };
  if (!SITE_RELEASE_PATTERN.test(walk.target)) return { status: 'absent' };
  try {
    return await proveTarget(walk);
  } catch (error) {
    return failedAnswer(walk, error);
  }
}
