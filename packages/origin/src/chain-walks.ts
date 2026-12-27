// Walks of a committed chain of site releases, from its reference back to the first release already known
// (contract §2.1). What a walk proves is up to its caller (eligibility.ts).
import type { SiteRefRecord, SiteReleaseId, SiteReleaseRecord } from '@foliwake/versioned-repository/foliwake-records';
import { Unavailable } from './errors.js';
import type { ReadLimits } from './read-limits.js';
import { type Layout, type ReadState, RELEASE_ID_PATTERN, readRef, readSiteRelease } from './release-reads.js';
import type { WalkPlace, WalkPlaces } from './walk-places.js';

/** A committed chain as a walk reads it. */
export interface Chain {
  /** What messages call it: the key of its reference. */
  ref: string;
  limits: ReadLimits | null;
  /** The reference, asked of the store every time; null when the chain has no release yet. */
  readRef(): Promise<SiteRefRecord | null>;
  readSiteRelease(id: string): Promise<SiteReleaseRecord>;
}

/** The chain of one channel, read as an origin's handler reads it. */
export function chainOf(state: ReadState, layout: Layout): Chain {
  return {
    ref: layout.ref,
    limits: state.limits,
    readRef: () => readRef(state, layout),
    readSiteRelease: (id) => readSiteRelease(state, id, layout),
  };
}

export function assertReleaseId(id: string): void {
  if (!RELEASE_ID_PATTERN.test(id)) throw new Unavailable(`invalid site release id ${id}`);
}

/**
 * The releases from a chain's reference back to the first already-known one, newest first. Every release
 * on that path is committed (contract §3.3 parent rule). `readSiteRef`: the reference as this request read
 * it, if it did. A walk that cannot reach the end of that path throws: it never returns as if it had.
 */
async function* releasesOfChain(
  chain: Chain,
  known: Set<string>,
  readSiteRef?: SiteRefRecord | null,
): AsyncGenerator<{ id: SiteReleaseId; siteRelease: SiteReleaseRecord }> {
  const siteRef = readSiteRef === undefined ? await chain.readRef() : readSiteRef;
  if (!siteRef) return;
  const visited = new Set<string>();
  let id: SiteReleaseId | null = siteRef.site_release;
  while (id && !known.has(id)) {
    assertReleaseId(id);
    if (visited.has(id)) throw cycleAt(chain, id);
    visited.add(id);
    const siteRelease: SiteReleaseRecord = await chain.readSiteRelease(id);
    yield { id, siteRelease };
    id = siteRelease.parent;
  }
}

function cycleAt(chain: Chain, id: string): Unavailable {
  return new Unavailable(`the history of ${chain.ref} has a cycle at ${id}`);
}

/** Tasks run at most `limit` at once. The first failure stops new ones and is thrown by `add` or `rethrow`. */
function boundedTasks(limit: number) {
  const running = new Set<Promise<void>>();
  let failure: { error: unknown } | null = null;
  const throwIfFailed = (): void => {
    if (failure) throw failure.error;
  };
  return {
    async add(task: () => Promise<void>): Promise<void> {
      while (running.size >= limit) await Promise.race(running);
      throwIfFailed();
      const run: Promise<void> = task()
        .catch((error: unknown) => {
          failure ??= { error };
        })
        .finally(() => running.delete(run));
      running.add(run);
    },
    /** Waits for what is running; it never throws, so a walk that failed still leaves nothing behind. */
    async idle(): Promise<void> {
      await Promise.all(running);
    },
    rethrow: throwIfFailed,
  };
}

// While the chain is followed one site release at a time, the records each release names are read beside
// it, this many at once: a cold walk costs about one store round trip per release, not one per record.
const RELEASES_LEARNED_AT_ONCE = 8;

// Without limits: the whole path, its records read beside it. Nothing is recorded as walked (`known`) unless
// the whole segment was readable, so a failed walk is walked again. What `onRelease` proved before the
// failure stays proved: every release it was given is committed.
export async function walkChain(
  chain: Chain,
  known: Set<string>,
  onRelease: (siteRelease: SiteReleaseRecord) => Promise<void>,
  siteRef?: SiteRefRecord | null,
): Promise<void> {
  if (chain.limits) throw new TypeError('walkChain reads a whole history; with read limits, walkChainWithinLimits');
  const discovered: SiteReleaseId[] = [];
  const learning = boundedTasks(RELEASES_LEARNED_AT_ONCE);
  try {
    for await (const { id, siteRelease } of releasesOfChain(chain, known, siteRef)) {
      discovered.push(id);
      await learning.add(() => onRelease(siteRelease));
    }
  } finally {
    await learning.idle();
  }
  learning.rethrow();
  for (const id of discovered) known.add(id);
}

/** What a walk with limits ends with. Only `absent` lets a caller answer 404. */
export type WalkOutcome<T> = { kind: 'proved'; proof: T } | { kind: 'absent' } | { kind: 'incomplete'; reason: string };

/** What a visit of one release found, and whether its evidence is kept (so no later walk reads it again). */
export interface Visit<T> {
  proof: T | null;
  retained: boolean;
}

/** What a walk looks for. */
export interface Question<T> {
  /** The same text for the same question: its place is kept by it. */
  id: string;
  visit(siteRelease: SiteReleaseRecord): Promise<Visit<T>>;
  /** What the evidence kept now says; null when it proves nothing. */
  provedByKept(): T | null;
}

/**
 * What the walks of one chain have learned. `known`: releases whose evidence is kept, and the evidence of
 * every release older than them. `learned`: releases whose evidence is kept, each with its parent, by walks
 * that stopped short of `known`; the next walk passes them without reading them and goes on below.
 */
export interface ChainProgress {
  known: Set<string>;
  learned: Map<string, SiteReleaseId | null>;
  /** Changes whenever kept evidence is dropped: a walk that passed kept evidence then proves no absence. */
  generation: () => number;
  /** How far each question was looked for; kept when evidence is dropped. */
  places: WalkPlaces;
}

/** One walk's own account: where it is, what it passed, how much it read. */
interface WalkCursor {
  /** The release the chain's reference named when the walk began. */
  head: SiteReleaseId | null;
  id: SiteReleaseId | null;
  /** The question's place when the walk began. */
  place: WalkPlace | undefined;
  isPlaceUsed: boolean;
  passed: SiteReleaseId[];
  visited: Set<string>;
  reads: number;
  /** Every release this walk passed is kept evidence, so a complete walk may record the path as known. */
  isAllKept: boolean;
  /** The walk passed releases by kept evidence instead of reading them. */
  isRelyingOnKept: boolean;
}

function startCursor(head: SiteReleaseId | null, place: WalkPlace | undefined): WalkCursor {
  return {
    head,
    id: head,
    place,
    isPlaceUsed: false,
    passed: [],
    visited: new Set(),
    reads: 0,
    isAllKept: true,
    isRelyingOnKept: false,
  };
}

function readsAllowed(chain: Chain): number {
  return chain.limits?.maxHistoryReleases ?? Infinity;
}

/** Moves the cursor past releases an earlier walk learned, without reading them. */
function passLearned(chain: Chain, progress: ChainProgress, cursor: WalkCursor): void {
  while (cursor.id && progress.learned.has(cursor.id)) {
    if (cursor.visited.has(cursor.id)) throw cycleAt(chain, cursor.id);
    cursor.visited.add(cursor.id);
    cursor.passed.push(cursor.id);
    cursor.isRelyingOnKept = true;
    cursor.id = progress.learned.get(cursor.id) ?? null;
  }
}

/** Whether the cursor is at a release that an earlier walk for the same question checked. */
function isInCheckedPart({ id, place, isPlaceUsed, visited }: WalkCursor): boolean {
  if (id === null || place === undefined || isPlaceUsed || visited.has(id)) return false;
  const isAtOrBelowStart = id === place.from || visited.has(place.from);
  return isAtOrBelowStart && id !== place.next && !visited.has(place.next);
}

/**
 * Moves the cursor past releases that need no read: by kept evidence, else to the place of the question. What is
 * passed by its place has no evidence, so the path is then not recorded as known.
 */
function passWithoutReading(chain: Chain, progress: ChainProgress, cursor: WalkCursor): void {
  passLearned(chain, progress, cursor);
  if (!isInCheckedPart(cursor) || progress.known.has(cursor.id!)) return;
  cursor.id = cursor.place!.next;
  cursor.isPlaceUsed = true;
  cursor.isAllKept = false;
  passLearned(chain, progress, cursor);
}

/**
 * Keeps that the question is to be looked for from `next` on. A place that a walk beside this one kept meanwhile
 * stays: walks that began earlier never put a later one back.
 */
function keepPlace({ places }: ChainProgress, id: string, { head, place }: WalkCursor, next: SiteReleaseId): void {
  if (head === null || head === next) return;
  const present = places.get(id);
  const isFromAnotherWalk = present !== undefined && present !== place;
  if (!isFromAnotherWalk) places.set(id, { from: head, next });
}

/** A walk that reached the end of the path and kept every release on it: the whole path is known now. */
function recordCompleteWalk(progress: ChainProgress, cursor: WalkCursor): void {
  for (const id of cursor.passed) {
    progress.known.add(id);
    progress.learned.delete(id);
  }
}

function incomplete(reason: string): { kind: 'incomplete'; reason: string } {
  return { kind: 'incomplete', reason };
}

/**
 * With limits: from the chain's reference back, one release in memory at a time, until a visit proves
 * what is asked or the path ends. The release live now comes first, so the usual request reads one.
 *
 * `absent` only when every release on the path was checked: by this walk, by earlier ones for the same question
 * (walk-places.ts), or by kept evidence that no request dropped meanwhile (`provedByKept` looks at that evidence
 * when the walk ends). Reading more than `maxHistoryReleases` releases stops the walk `incomplete`. What it learned
 * and kept is recorded in `progress.learned` for every question, and its place for this one, so the next walk goes on
 * below, a bounded batch per request, also when the evidence was dropped. Nothing is recorded as `known` unless
 * every release on the path was kept and no evidence was dropped meanwhile.
 */
export async function walkChainWithinLimits<T>(
  chain: Chain,
  progress: ChainProgress,
  question: Question<T>,
): Promise<WalkOutcome<T>> {
  const generation = progress.generation();
  const siteRef = await chain.readRef();
  const cursor = startCursor(siteRef?.site_release ?? null, progress.places.get(question.id));
  while (true) {
    passWithoutReading(chain, progress, cursor);
    if (!cursor.id) break;
    if (progress.known.has(cursor.id)) {
      cursor.isRelyingOnKept = true;
      break;
    }
    const id: SiteReleaseId = cursor.id;
    assertReleaseId(id);
    if (cursor.visited.has(id)) throw cycleAt(chain, id);
    if (cursor.reads >= readsAllowed(chain)) return stoppedAt(id, chain, progress, cursor, generation, question);
    cursor.visited.add(id);
    cursor.reads += 1;
    const proved = await visitRelease(chain, progress, cursor, id, question);
    if (proved) return proved;
  }
  return endOfPath(chain, progress, cursor, generation, question);
}

/**
 * The walk read all it may and stands at `next`, unread. As at the end of a path, kept evidence is looked at with no
 * wait before the generation check: only then is everything above `next` checked for the question.
 */
function stoppedAt<T>(
  next: SiteReleaseId,
  chain: Chain,
  progress: ChainProgress,
  cursor: WalkCursor,
  generation: number,
  question: Question<T>,
): WalkOutcome<T> {
  const kept = question.provedByKept();
  if (kept !== null) return { kind: 'proved', proof: kept };
  const isDropped = progress.generation() !== generation;
  if (!(isDropped && cursor.isRelyingOnKept)) keepPlace(progress, question.id, cursor, next);
  return incomplete(`the walk of ${chain.ref} read ${cursor.reads} releases, its limit, before its end`);
}

/**
 * The walk reached the end of the path. Kept evidence is looked at here, with no wait between it and the
 * generation check: a walk beside this one may have kept the key in a release this one passed.
 */
function endOfPath<T>(
  chain: Chain,
  progress: ChainProgress,
  cursor: WalkCursor,
  generation: number,
  question: Question<T>,
): WalkOutcome<T> {
  const kept = question.provedByKept();
  if (kept !== null) return { kind: 'proved', proof: kept };
  const isDropped = progress.generation() !== generation;
  if (isDropped && cursor.isRelyingOnKept) {
    return incomplete(`evidence of ${chain.ref} was dropped while it was walked`);
  }
  // Evidence dropped while it walked: what it kept before the drop is gone, so the path is not known.
  if (cursor.isAllKept && !isDropped) recordCompleteWalk(progress, cursor);
  return { kind: 'absent' };
}

/**
 * Reads and visits one release, recording it as learned when its evidence is kept. The release that proves the
 * question becomes its place, so that one read proves it again when the evidence is gone.
 */
async function visitRelease<T>(
  chain: Chain,
  progress: ChainProgress,
  cursor: WalkCursor,
  id: SiteReleaseId,
  question: Question<T>,
): Promise<{ kind: 'proved'; proof: T } | null> {
  const siteRelease: SiteReleaseRecord = await chain.readSiteRelease(id);
  const generation = progress.generation();
  const { proof, retained } = await question.visit(siteRelease);
  if (proof !== null) {
    keepPlace(progress, question.id, cursor, id);
    return { kind: 'proved', proof };
  }
  const isKept = retained && progress.generation() === generation;
  if (isKept) progress.learned.set(id, siteRelease.parent);
  cursor.isAllKept &&= isKept;
  cursor.passed.push(id);
  cursor.id = siteRelease.parent;
  return null;
}
