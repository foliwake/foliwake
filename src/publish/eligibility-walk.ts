// The publisher's walk of a channel's committed history for the eligibility index (design §6.5, §6.6):
// from a release along `parent`, collecting what each release adds (eligibility-members.ts), within
// bounds on releases, record bytes and time. It stops at the first release, at a bound, at a record it
// cannot read, or, when asked, at the first release that carries a summary. It never guesses: a walk
// that did not reach its end says so, and the caller writes no root from it.
import { type Channel, type EligibilityHeadRecord } from '@foliwake/release-formats/eligibility';

import { type CodeFacts, type ReleaseMembers, addMediaOf, codeMemberOf, emptyMembers } from './eligibility-members.js';
import { type FieldSummary, fieldOf, readHead } from './eligibility-reads.js';
import {
  type ContentReleaseId,
  type ContentReleaseRecord,
  type SiteReleaseId,
  type SiteReleaseRecord,
  channelPrefix,
  contentReleaseKey,
  siteReleaseKey,
  trustRecord,
} from './records.js';
import type { Store } from '../store/types.js';

/** How far a publish walks by itself: releases, bytes of records read, milliseconds. */
export interface WalkBounds {
  releases: number;
  bytes: number;
  ms: number;
}

export const CATCH_UP_BOUNDS: WalkBounds = Object.freeze({ releases: 32, bytes: 64 * 1024 * 1024, ms: 30_000 });

/** What is left of the bounds of one publish; shared by every walk that publish makes. */
export interface WalkBudget {
  releases: number;
  bytes: number;
  deadline: number;
  readonly nowMs: () => number;
}

export function walkBudget(bounds: WalkBounds, nowMs: () => number): WalkBudget {
  return { releases: bounds.releases, bytes: bounds.bytes, deadline: nowMs() + bounds.ms, nowMs };
}

/** A summary met on a walk: the release's field (valid or malformed), or its head record. */
export type MetSummary = Exclude<FieldSummary, { kind: 'none' }> | { kind: 'head'; head: EligibilityHeadRecord };

export type WalkEnd =
  | { kind: 'first' }
  | { kind: 'summary'; id: SiteReleaseId; record: SiteReleaseRecord; summary: MetSummary }
  | { kind: 'bound'; why: string }
  | { kind: 'unreadable'; why: string };

export interface WalkResult {
  members: ReleaseMembers;
  end: WalkEnd;
  /** Problems met that did not stop the walk (an unusable head record). */
  notes: string[];
}

export interface WalkRequest {
  /** The first release: collected without a look at its summary (the caller looked). */
  start: { id: SiteReleaseId; record: SiteReleaseRecord };
  /** Stop before the first older release that carries a summary (catch-up), or read records only (rebuild). */
  stopAtSummary: boolean;
  budget: WalkBudget;
}

const SITE_RELEASE_ID = /^sr_[0-9a-f]{32,64}$/;
const CONTENT_READS_AT_ONCE = 8;

type ReadOutcome<T> = { ok: true; value: T } | { ok: false; end: WalkEnd };

/** The site and channel a walk reads, over its store. */
export interface WalkContext {
  store: Store;
  site: string;
  channel: Channel;
}

interface Collected {
  members: ReleaseMembers;
  contentReleases: Set<ContentReleaseId>;
  notes: string[];
}

function spend(budget: WalkBudget, bytes: number): WalkEnd | null {
  budget.bytes -= bytes;
  if (budget.bytes < 0) return { kind: 'bound', why: 'the catch-up read more record bytes than its bound' };
  if (budget.nowMs() > budget.deadline) return { kind: 'bound', why: 'the catch-up ran past its time bound' };
  return null;
}

async function readJson(ctx: WalkContext, key: string, budget: WalkBudget): Promise<ReadOutcome<unknown>> {
  const got = await ctx.store.get(key);
  if (got.status !== 'ok') return { ok: false, end: { kind: 'unreadable', why: `${key} is missing` } };
  const over = spend(budget, got.body.byteLength);
  if (over) return { ok: false, end: over };
  try {
    return { ok: true, value: JSON.parse(got.body.toString('utf8')) as unknown };
  } catch {
    return { ok: false, end: { kind: 'unreadable', why: `${key} is not JSON` } };
  }
}

async function readSiteRelease(ctx: WalkContext, id: SiteReleaseId, budget: WalkBudget) {
  const read = await readJson(ctx, siteReleaseKey(id, channelPrefix(ctx.channel)), budget);
  if (!read.ok) return read;
  return { ok: true, value: trustRecord('site-release', read.value) } satisfies ReadOutcome<SiteReleaseRecord>;
}

/** The summary of an older release: its field, else its head record; null when it has neither. */
async function summaryOf(ctx: WalkContext, id: SiteReleaseId, record: SiteReleaseRecord, notes: string[]) {
  const own = fieldOf(record);
  if (own.kind !== 'none') return own satisfies MetSummary;
  const head = await readHead(ctx.store, ctx.site, ctx.channel, id);
  if (head.ok) return { kind: 'head', head: head.head } satisfies MetSummary;
  if (!head.absent) notes.push(head.why);
  return null;
}

/** The next release to visit, or why the walk ends before it. */
function nextId(record: SiteReleaseRecord, seen: Set<string>): SiteReleaseId | WalkEnd {
  const parent: unknown = record.parent;
  if (parent === null) return { kind: 'first' };
  if (typeof parent !== 'string' || !SITE_RELEASE_ID.test(parent)) {
    return { kind: 'unreadable', why: `a release names an invalid parent ${JSON.stringify(parent)}` };
  }
  if (seen.has(parent)) return { kind: 'unreadable', why: `the history has a cycle at ${parent}` };
  return parent as SiteReleaseId;
}

/** Counts one release against the bounds and notes what it adds; a WalkEnd when a bound is reached. */
function collect(channel: Channel, record: SiteReleaseRecord, into: Collected, budget: WalkBudget): WalkEnd | null {
  if (budget.releases <= 0) return { kind: 'bound', why: 'the history is longer than the catch-up bound' };
  budget.releases -= 1;
  const code = codeMemberOf(channel, record as CodeFacts);
  if (code !== null) into.members.code.push(code);
  into.contentReleases.add(record.content_release);
  return null;
}

/** Walks site releases; the content releases they name are read afterwards, once each. */
async function walkReleases(ctx: WalkContext, request: WalkRequest, into: Collected): Promise<WalkEnd> {
  const { start, stopAtSummary, budget } = request;
  const seen = new Set<string>([start.id]);
  let record = start.record;
  for (;;) {
    const stop = collect(ctx.channel, record, into, budget);
    if (stop) return stop;
    const next = nextId(record, seen);
    if (typeof next !== 'string') return next;
    seen.add(next);
    const read = await readSiteRelease(ctx, next, budget);
    if (!read.ok) return read.end;
    record = read.value;
    const summary = stopAtSummary ? await summaryOf(ctx, next, record, into.notes) : null;
    if (summary) return { kind: 'summary', id: next, record, summary };
  }
}

/** Reads each distinct content release once, a few at once, and adds its media. */
async function addContentMedia(ctx: WalkContext, into: Collected, budget: WalkBudget): Promise<WalkEnd | null> {
  const ids = [...into.contentReleases];
  const prefix = channelPrefix(ctx.channel);
  for (let at = 0; at < ids.length; at += CONTENT_READS_AT_ONCE) {
    const batch = ids.slice(at, at + CONTENT_READS_AT_ONCE);
    const reads = await Promise.all(batch.map((id) => readJson(ctx, contentReleaseKey(id, prefix), budget)));
    for (const read of reads) {
      if (!read.ok) return read.end;
      const record = trustRecord('content-release', read.value) as ContentReleaseRecord;
      addMediaOf(ctx.channel, record.entries ?? {}, into.members);
    }
  }
  return null;
}

/** Walks from `start`; the members are complete only when `end` is `first` or `summary`. */
export async function walkHistory(ctx: WalkContext, request: WalkRequest): Promise<WalkResult> {
  const into: Collected = { members: emptyMembers(ctx.channel), contentReleases: new Set(), notes: [] };
  const end = await walkReleases(ctx, request, into);
  const usable = end.kind === 'first' || end.kind === 'summary';
  const failed = usable ? await addContentMedia(ctx, into, request.budget) : null;
  return { members: into.members, end: failed ?? end, notes: into.notes };
}
