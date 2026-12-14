// The publisher's walk of a channel's committed history for the eligibility index (design §6.5, §6.6):
// from a release along `parent`, collecting what each release adds (eligibility-members.ts), within
// bounds on releases, record bytes and time, each checked before a record is read. It stops at the first
// release, at a bound, at a record it cannot read or that is malformed, or, when asked, at the first release
// that carries a summary. It never guesses: a walk that did not read everything says so, and the caller writes
// no root from it.
import { type Channel, type EligibilityHeadRecord } from '@foliwake/release-formats/eligibility';

import { type CodeFacts, type ReleaseMembers, addMediaOf, codeMemberOf, emptyMembers } from './eligibility-members.js';
import { type FieldSummary, fieldOf, readBounded, readHead } from './eligibility-reads.js';
import {
  type ContentReleaseId,
  type SiteReleaseId,
  type SiteReleaseRecord,
  channelPrefix,
  contentReleaseId,
  contentReleaseKey,
  siteReleaseKey,
  trustRecord,
} from './records.js';
import type { Store } from '../store/types.js';
import { reportStoreIntegrityFailure } from '@foliwake/versioned-repository/store';

/** How far a publish walks by itself: releases, bytes of records read, milliseconds. */
export interface WalkBounds {
  releases: number;
  bytes: number;
  ms: number;
}

export const CATCH_UP_BOUNDS: WalkBounds = Object.freeze({ releases: 32, bytes: 64 * 1024 * 1024, ms: 30_000 });

/**
 * What is left of the bounds of one publish; shared by every walk that publish makes. `contentRead`: content
 * releases a walk of this budget already read whole (a later walk does not read them again).
 */
export interface WalkBudget {
  releases: number;
  bytes: number;
  deadline: number;
  readonly nowMs: () => number;
  readonly contentRead: Set<string>;
}

export function walkBudget(bounds: WalkBounds, nowMs: () => number): WalkBudget {
  const deadline = nowMs() + bounds.ms;
  return { releases: bounds.releases, bytes: bounds.bytes, deadline, nowMs, contentRead: new Set() };
}

/** Marks work that did not finish before the deadline. */
export const LATE = Symbol('late');

/**
 * The result of `start()`, or LATE when the deadline passes first. Nothing is started once the deadline has
 * passed. A started store call that is late goes on in the background and its result is dropped: nothing waits
 * for it, and its failure is not reported.
 */
export async function beforeDeadline<T>(budget: WalkBudget, start: () => Promise<T>): Promise<T | typeof LATE> {
  const left = budget.deadline - budget.nowMs();
  if (left <= 0) return LATE;
  const work = start();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof LATE>((resolve) => {
    timer = setTimeout(() => resolve(LATE), left);
  });
  try {
    const first = await Promise.race([work, late]);
    if (first === LATE || pastDeadline(budget)) {
      work.catch(() => undefined);
      return LATE;
    }
    return first;
  } finally {
    clearTimeout(timer);
  }
}

/** The check a bounded read makes again right before it opens an object. */
export const inTime = (budget: WalkBudget) => () => !pastDeadline(budget);

/**
 * A summary met on a walk: the release's field (valid or malformed), its head record, or a head record that is
 * there and refused (an unusable summary: nothing older may be reused past it).
 */
export type MetSummary =
  | Exclude<FieldSummary, { kind: 'none' }>
  | { kind: 'head'; head: EligibilityHeadRecord }
  | { kind: 'refused_head'; why: string };

/** Why a walk stopped before the first release, or could not read what it walked. */
export type WalkStop = { kind: 'bound'; why: string } | { kind: 'unreadable'; why: string };

export type WalkEnd =
  { kind: 'first' } | { kind: 'summary'; id: SiteReleaseId; record: SiteReleaseRecord; summary: MetSummary } | WalkStop;

export interface WalkResult {
  members: ReleaseMembers;
  /** Where the walk of site releases stopped. */
  end: WalkEnd;
  /** Why the content releases of the releases walked could not all be read: the members are then incomplete. */
  contentFailure: WalkStop | null;
  /** The newest `eligibility` field met after the start: its valid epoch, `malformed`, or null when none. */
  lineage: number | 'malformed' | null;
}

export interface WalkRequest {
  /**
   * The first release: collected without a look at its summary (the caller looked). `counted`: an earlier walk
   * of the same budget already read it, so it does not count against the release bound again.
   */
  start: { id: SiteReleaseId; record: SiteReleaseRecord; counted?: boolean };
  /** Stop before the first older release that carries a summary (catch-up), or read records only (rebuild). */
  stopAtSummary: boolean;
  budget: WalkBudget;
}

/** True when a walk read every record from its start to the first release. */
export const reachedFirst = (walked: WalkResult): boolean => walked.end.kind === 'first' && !walked.contentFailure;

/** True when the time of the budget is spent. */
export const pastDeadline = (budget: WalkBudget): boolean => budget.nowMs() > budget.deadline;

const SITE_RELEASE_ID = /^sr_[0-9a-f]{32,64}$/;
const CONTENT_RELEASE_ID = /^cr_[0-9a-f]{64}$/;
const CODE_RELEASE_ID = /^cd_[0-9a-f]{32,64}$/;
const CONTENT_READS_AT_ONCE = 8;
/** A record is read only within what is left of the byte budget; this is the most one read may ask for. */
const RECORD_CEILING = Number.MAX_SAFE_INTEGER;

type ReadOutcome<T> = { ok: true; value: T } | { ok: false; end: WalkStop };

/** The site and channel a walk reads, over its store. */
export interface WalkContext {
  store: Store;
  site: string;
  channel: Channel;
}

interface Collected {
  members: ReleaseMembers;
  contentReleases: Set<ContentReleaseId>;
  lineage: number | 'malformed' | null;
}

const bound = (why: string): WalkStop => ({ kind: 'bound', why });

/** An unreadable record found damaged in the store: reported as an integrity failure. */
function damaged(ctx: WalkContext, why: string): WalkStop {
  reportStoreIntegrityFailure(ctx.store);
  return unreadable(why);
}
const unreadable = (why: string): WalkStop => ({ kind: 'unreadable', why });

/** Reserves a record's bytes from the budget before they are read (synchronous: reads made at once share it). */
function reserve(budget: WalkBudget, size: number): boolean {
  if (size > budget.bytes) return false;
  budget.bytes -= size;
  return true;
}

const TIME_BOUND = 'the catch-up ran past its time bound';
const UNBOUNDED = 'the store cannot give a record size before it is read, so the catch-up cannot be bounded';

/** Reads a record within the budget: before the deadline, its size reserved before its bytes are read. */
async function readJson(ctx: WalkContext, key: string, budget: WalkBudget): Promise<ReadOutcome<unknown>> {
  const admit = (size: number) => reserve(budget, size);
  const limit = { ceiling: RECORD_CEILING, admit, sizeFirst: 'required' as const, stillInTime: inTime(budget) };
  const read = await beforeDeadline(budget, () => readBounded(ctx.store, key, limit));
  if (read === LATE || read.status === 'late') return { ok: false, end: bound(TIME_BOUND) };
  if (read.status === 'unbounded') return { ok: false, end: bound(UNBOUNDED) };
  if (read.status === 'oversize')
    return { ok: false, end: bound('the catch-up read more record bytes than its bound') };
  // Every record read here is named by a committed record, and none is ever deleted: missing is damage, reported.
  if (read.status === 'missing') return { ok: false, end: damaged(ctx, `${key} is missing`) };
  if (read.status === 'damaged') return { ok: false, end: unreadable(read.why) };
  try {
    return { ok: true, value: JSON.parse(read.bytes.toString('utf8')) as unknown };
  } catch {
    // Bytes read whole that are not JSON are a damaged committed record, not a slow or failed read: reported.
    return { ok: false, end: damaged(ctx, `${key} is not JSON`) };
  }
}

/** The fields of a site release the walk relies on, checked: records are trusted by type only. */
function siteReleaseProblem(value: unknown): string | null {
  const record = value as Partial<SiteReleaseRecord> | null;
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return 'is not an object';
  if (typeof record.content_release !== 'string' || !CONTENT_RELEASE_ID.test(record.content_release)) {
    return 'names no valid content release';
  }
  if (typeof record.code_release !== 'string' || !CODE_RELEASE_ID.test(record.code_release)) {
    return 'names no valid code release';
  }
  return null;
}

async function readSiteRelease(ctx: WalkContext, id: SiteReleaseId, budget: WalkBudget) {
  const key = siteReleaseKey(id, channelPrefix(ctx.channel));
  const read = await readJson(ctx, key, budget);
  if (!read.ok) return read;
  const problem = siteReleaseProblem(read.value);
  // A committed site release without the fields every release has is store damage: reported.
  if (problem) return { ok: false, end: damaged(ctx, `${key} ${problem}`) } satisfies ReadOutcome<never>;
  return { ok: true, value: trustRecord('site-release', read.value) } satisfies ReadOutcome<SiteReleaseRecord>;
}

/**
 * The summary of an older release: its field, else its head record (refused or not); null without either; a
 * WalkStop when the head record could not be read before the deadline.
 */
async function summaryOf(ctx: WalkContext, id: SiteReleaseId, record: SiteReleaseRecord, budget: WalkBudget) {
  const own = fieldOf(record);
  if (own.kind !== 'none') return own satisfies MetSummary;
  const head = await beforeDeadline(budget, () => readHead(ctx.store, ctx.site, ctx.channel, id, inTime(budget)));
  if (head === LATE || (!head.ok && head.late)) return bound(TIME_BOUND);
  if (head.ok) return { kind: 'head', head: head.head } satisfies MetSummary;
  return head.absent ? null : ({ kind: 'refused_head', why: head.why } satisfies MetSummary);
}

/** The next release to visit, or why the walk ends before it. */
function nextId(record: SiteReleaseRecord, seen: Set<string>): SiteReleaseId | WalkEnd {
  const parent: unknown = record.parent;
  if (parent === null) return { kind: 'first' };
  if (typeof parent !== 'string' || !SITE_RELEASE_ID.test(parent)) {
    // Never serialized: an untrusted value can be nested deeper than a serializer's stack.
    return unreadable(`a release names an invalid parent (a ${Array.isArray(parent) ? 'list' : typeof parent})`);
  }
  if (seen.has(parent)) return unreadable(`the history has a cycle at ${parent}`);
  return parent as SiteReleaseId;
}

/** Notes what one release adds, and its field's epoch when no newer field was met. */
function collect(channel: Channel, record: SiteReleaseRecord, into: Collected, isStart: boolean): void {
  const code = codeMemberOf(channel, record as CodeFacts);
  if (code !== null) into.members.code.push(code);
  into.contentReleases.add(record.content_release);
  if (isStart || into.lineage !== null) return;
  const own = fieldOf(record);
  if (own.kind === 'malformed') into.lineage = 'malformed';
  else if (own.kind === 'field') into.lineage = own.field.epoch;
}

/** The next release, read, after the release allowance and the deadline are checked. */
async function stepTo(ctx: WalkContext, next: SiteReleaseId, budget: WalkBudget) {
  if (budget.releases <= 0) return { ok: false, end: bound('the history is longer than the catch-up bound') } as const;
  budget.releases -= 1;
  return readSiteRelease(ctx, next, budget);
}

/** Walks site releases; the content releases they name are read afterwards, once each. */
async function walkReleases(ctx: WalkContext, request: WalkRequest, into: Collected): Promise<WalkEnd> {
  const { start, stopAtSummary, budget } = request;
  const problem = siteReleaseProblem(start.record);
  if (problem) return damaged(ctx, `${start.id} ${problem}`);
  if (!start.counted && budget.releases <= 0) return bound('the history is longer than the catch-up bound');
  if (!start.counted) budget.releases -= 1;
  const seen = new Set<string>([start.id]);
  let record = start.record;
  collect(ctx.channel, record, into, true);
  for (;;) {
    const next = nextId(record, seen);
    // An invalid parent link or a cycle in committed records is store damage: reported.
    if (typeof next !== 'string') return next.kind === 'unreadable' ? damaged(ctx, next.why) : next;
    seen.add(next);
    const read = await stepTo(ctx, next, budget);
    if (!read.ok) return read.end;
    record = read.value;
    const summary = stopAtSummary ? await summaryOf(ctx, next, record, budget) : null;
    if (summary && (summary.kind === 'bound' || summary.kind === 'unreadable')) return summary;
    if (summary) return { kind: 'summary', id: next, record, summary };
    collect(ctx.channel, record, into, false);
  }
}

/** One content release, read and checked against its id, its media added. */
async function addContentRelease(ctx: WalkContext, id: ContentReleaseId, into: Collected, budget: WalkBudget) {
  const key = contentReleaseKey(id, channelPrefix(ctx.channel));
  const read = await readJson(ctx, key, budget);
  if (!read.ok) return read.end;
  const record = trustRecord('content-release', read.value);
  // A committed record that is not what its id says is damage of the store: reported (live-code.ts re-checks).
  if (!hashesTo(record, id)) return damaged(ctx, `${key} does not hash to its id`);
  if (!addMediaOf(ctx.channel, entriesOf(record), into.members)) return damaged(ctx, `${key} has malformed entries`);
  budget.contentRead.add(id);
  return null;
}

/** The `entries` of a parsed record, or undefined when it is not an object (a digest-valid `null`, a list). */
export function entriesOf(record: unknown): unknown {
  return record !== null && typeof record === 'object' && !Array.isArray(record)
    ? (record as { entries?: unknown }).entries
    : undefined;
}

/** True when a content record hashes to `id`; a record canonical JSON refuses (a float) does not. */
export function hashesTo(record: unknown, id: string): boolean {
  try {
    return contentReleaseId(trustRecord('content-release', record)) === id;
  } catch {
    return false;
  }
}

/** Reads each distinct content release once, a few at once, and adds its media. */
async function addContentMedia(ctx: WalkContext, into: Collected, budget: WalkBudget): Promise<WalkStop | null> {
  const ids = [...into.contentReleases].filter((id) => !budget.contentRead.has(id));
  for (let at = 0; at < ids.length; at += CONTENT_READS_AT_ONCE) {
    const batch = ids.slice(at, at + CONTENT_READS_AT_ONCE);
    const failures = await Promise.all(batch.map((id) => addContentRelease(ctx, id, into, budget)));
    const failure = failures.find((item) => item !== null);
    if (failure) return failure;
  }
  return null;
}

/**
 * Walks from `start`. Its members are complete when it reached the first release (`reachedFirst`), or when it
 * stopped at a summary with no content failure; `lineage` and the summary met are known either way.
 */
export async function walkHistory(ctx: WalkContext, request: WalkRequest): Promise<WalkResult> {
  const into: Collected = { members: emptyMembers(ctx.channel), contentReleases: new Set(), lineage: null };
  const end = await walkReleases(ctx, request, into);
  const usable = end.kind === 'first' || end.kind === 'summary';
  const contentFailure = usable ? await addContentMedia(ctx, into, request.budget) : null;
  return { members: into.members, end, contentFailure, lineage: into.lineage };
}
