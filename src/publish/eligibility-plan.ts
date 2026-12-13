// The eligibility index of a new site release, planned (design §6): the base from the release its `parent`
// names, by the precedence of §6.3; the merge of what this release adds; a rebuild from records when the
// base is broken (§6.6); a bounded catch-up when the parent carries no summary (§6.5). Nothing is written
// here: the plan lists the pieces to upload (shards, then the root) and the field to put in the release.
// Never partial: whatever cannot be completed gives a field without a root, or no field.
import {
  type Channel,
  type Digest,
  type EligibilityDiagnostic,
  type EligibilityField,
  type EligibilityRoot,
  type StoredPiece,
  type UnindexedReason,
  buildEligibilityIndex,
  mergeEligibilityIndex,
} from '@foliwake/release-formats/eligibility';

import {
  type CodeFacts,
  type ReleaseMembers,
  addMembers,
  asAdditions,
  releaseMembers,
  withoutKnown,
} from './eligibility-members.js';
import { type HeadRead, fieldOf, readHead, readRoot, readShardBytes } from './eligibility-reads.js';
import {
  type MetSummary,
  type WalkBounds,
  type WalkBudget,
  type WalkContext,
  walkBudget,
  walkHistory,
} from './eligibility-walk.js';
import {
  type ContentReleaseRecord,
  type SiteReleaseId,
  type SiteReleaseRecord,
  channelPrefix,
  contentReleaseKey,
} from './records.js';
import type { Store } from '../store/types.js';

/** One condition of the plan, reported with the operation; the release still goes out. */
export interface EligibilityWarning {
  code: string;
  message: string;
}

/** The field of the new release (null: none, unknown lineage) and the pieces to upload first. */
export interface EligibilityPlan {
  field: EligibilityField | null;
  /** Shards, then the root last. Empty when the field names an existing root or no root. */
  pieces: StoredPiece[];
  warnings: EligibilityWarning[];
}

/** The release `parent` names, as the writer captured it with the CAS token it commits against. */
export interface EligibilityParent {
  id: SiteReleaseId;
  record: SiteReleaseRecord;
  /** Its content release's entries, when the writer holds them already (else read once). */
  entries?: ContentReleaseRecord['entries'];
}

export interface EligibilityRequest {
  channel: Channel;
  parent: EligibilityParent | null;
  /** The new release's code facts (`code_release`, `preview_update`) and the entries it lists. */
  release: CodeFacts;
  entries: ContentReleaseRecord['entries'];
}

export interface PlannerDeps {
  store: Store;
  site: string;
  nowMs: () => number;
  bounds: WalkBounds;
  forEachBounded: <T>(items: readonly T[], fn: (item: T) => Promise<void>) => Promise<void>;
  /** A committed content release of the channel (the parent's), read through the operation's record reader. */
  readEntries: (channel: Channel, id: string) => Promise<ContentReleaseRecord['entries']>;
}

const BACKFILL_HINT = 'run `foliwake eligibility backfill` to index this history';

/** The base of §6.3: a root (from the field or a head record), a rootless field, none, or a malformed field. */
type Base =
  | { kind: 'root'; digest: Digest; epoch: number }
  | { kind: 'rootless'; epoch: number; reason: UnindexedReason }
  | { kind: 'none' }
  | { kind: 'malformed'; why: string };

type MergeOutcome = { ok: true; plan: EligibilityPlan } | { ok: false; why: string };

const warn = (code: string, message: string): EligibilityWarning => ({ code, message });

const fromDiagnostics = (list: readonly EligibilityDiagnostic[]): EligibilityWarning[] =>
  list.map((item) => warn(item.code, item.message));

const rootless = (epoch: number, reason: UnindexedReason, warnings: EligibilityWarning[]): EligibilityPlan => ({
  field: { epoch, unindexed: reason },
  pieces: [],
  warnings,
});

const noField = (warnings: EligibilityWarning[]): EligibilityPlan => ({ field: null, pieces: [], warnings });

/** The site and channel a plan is for, over the planner's dependencies. */
type PlanContext = PlannerDeps & { channel: Channel };

const walkContext = (ctx: PlanContext): WalkContext => ({ store: ctx.store, site: ctx.site, channel: ctx.channel });

/** The canonical index of whole sets (a first release, a rebuild, a catch-up from the first release). */
function buildPlan(ctx: PlanContext, members: ReleaseMembers, epoch: number): EligibilityPlan {
  const built = buildEligibilityIndex({ site: ctx.site, channel: ctx.channel, sets: members });
  if (built.status === 'overflow') return rootless(epoch, 'overflow', fromDiagnostics(built.diagnostics));
  const field = { epoch, root: built.root.digest };
  return { field, pieces: [...built.shards, built.root], warnings: fromDiagnostics(built.warnings) };
}

/** Loads shards by digest into `into`; returns what could not be loaded (missing or oversize). */
async function loadShards(ctx: PlanContext, digests: readonly Digest[], into: Map<string, Uint8Array>) {
  const failures: string[] = [];
  await ctx.forEachBounded(digests, async (digest) => {
    const read = await readShardBytes(ctx.store, ctx.channel, digest);
    if (read.status === 'ok') into.set(digest, read.bytes);
    else failures.push(`shard ${digest} is ${read.status}`);
  });
  return failures;
}

/** The result of one merge round, as a plan; null while it still needs shards. */
function mergePlan(merged: ReturnType<typeof mergeEligibilityIndex>, epoch: number): MergeOutcome | null {
  if (merged.status === 'needs_shards') return null;
  if (merged.status === 'damaged') return { ok: false, why: `shard ${merged.digest}: ${merged.failure.code}` };
  if (merged.status === 'overflow') {
    return { ok: true, plan: rootless(epoch, 'overflow', fromDiagnostics(merged.diagnostics)) };
  }
  const field = { epoch, root: merged.root.digest };
  const pieces = merged.status === 'indexed' ? [...merged.shards, merged.root] : [];
  return { ok: true, plan: { field, pieces, warnings: fromDiagnostics(merged.warnings) } };
}

/** Merges `additions` into the root at `digest`, reading the shards the merge asks for. */
async function mergeOnto(ctx: PlanContext, base: { digest: Digest; epoch: number }, additions: ReleaseMembers) {
  const read = await readRoot(ctx.store, ctx.site, ctx.channel, base.digest);
  if (!read.ok) return { ok: false, why: read.why } satisfies MergeOutcome;
  const root: EligibilityRoot = read.root;
  const shards = new Map<string, Uint8Array>();
  // Each round loads every shard the merge named; a second round needs at most the rest of a split.
  for (let round = 0; round < 3; round += 1) {
    const merged = mergeEligibilityIndex({ base: root, additions: asAdditions(additions), shards });
    const outcome = mergePlan(merged, base.epoch);
    if (outcome) return outcome;
    const failures = await loadShards(ctx, (merged as { digests: Digest[] }).digests, shards);
    if (failures.length) return { ok: false, why: failures.join('; ') } satisfies MergeOutcome;
  }
  return { ok: false, why: 'the merge kept asking for shards' } satisfies MergeOutcome;
}

/** The members of the parent release itself, which its own sets already hold (§6.3 step 4). */
async function parentMembers(ctx: PlanContext, parent: EligibilityParent): Promise<ReleaseMembers> {
  const entries = parent.entries ?? (await ctx.readEntries(ctx.channel, parent.record.content_release));
  return releaseMembers(ctx.channel, parent.record, entries);
}

/** §6.3, the precedence table. A head record never overrides a root in a field (Q10). */
async function parentBase(ctx: PlanContext, parent: EligibilityParent, warnings: EligibilityWarning[]) {
  const own = fieldOf(parent.record);
  if (own.kind === 'malformed') return { kind: 'malformed', why: own.why } satisfies Base;
  if (own.kind === 'field' && own.field.root) {
    return { kind: 'root', digest: own.field.root, epoch: own.field.epoch } satisfies Base;
  }
  const head = await readHead(ctx.store, ctx.site, ctx.channel, parent.id);
  if (!head.ok && !head.absent) warnings.push(warn('ELIGIBILITY_HEAD_REFUSED', head.why));
  if (own.kind === 'field') return rootlessBase(own.field as RootlessField, head, warnings);
  if (head.ok) return { kind: 'root', digest: head.head.root, epoch: head.head.epoch } satisfies Base;
  return { kind: 'none' } satisfies Base;
}

type RootlessField = { epoch: number; unindexed: UnindexedReason };

/** A rootless parent: a head record of the same epoch gives its root; another epoch is refused. */
function rootlessBase(field: RootlessField, head: HeadRead, warnings: EligibilityWarning[]): Base {
  if (head.ok && head.head.epoch === field.epoch) return { kind: 'root', digest: head.head.root, epoch: field.epoch };
  if (head.ok) {
    const message = `head record of epoch ${head.head.epoch} beside a field of epoch ${field.epoch}`;
    warnings.push(warn('ELIGIBILITY_HEAD_REFUSED', message));
  }
  return { kind: 'rootless', epoch: field.epoch, reason: field.unindexed };
}

/** §6.6: the sets from the records alone, to the first release, within the bounds; nothing older is reused. */
async function rebuild(ctx: PlanContext, parent: EligibilityParent, additions: ReleaseMembers, base: Broken) {
  const budget = walkBudget(ctx.bounds, ctx.nowMs);
  const walked = await walkHistory(walkContext(ctx), { start: parent, stopAtSummary: false, budget });
  if (walked.end.kind !== 'first') {
    const message = `${base.why}; the rebuild stopped (${endWhy(walked.end)}); ${BACKFILL_HINT}`;
    return rootless(base.epoch, 'damaged_base', [warn('ELIGIBILITY_INDEX_DAMAGED', message)]);
  }
  addMembers(walked.members, additions);
  const damaged = warn('ELIGIBILITY_INDEX_DAMAGED', `${base.why}; rebuilt from the release records`);
  return withWarnings(buildPlan(ctx, walked.members, base.epoch), [damaged]);
}

type Broken = { epoch: number; why: string };

/** A parent with a root: merge what this release adds that the parent does not list itself. */
async function onRoot(ctx: PlanContext, parent: EligibilityParent, base: RootBase, additions: ReleaseMembers) {
  const candidates = withoutKnown(additions, await parentMembers(ctx, parent));
  const merged = await mergeOnto(ctx, base, candidates);
  if (merged.ok) return merged.plan;
  return rebuild(ctx, parent, additions, { epoch: base.epoch, why: merged.why });
}

type RootBase = Extract<Base, { kind: 'root' }>;

/** §6.5: walk to the newest summary (or the first release) and build on it; records only past a bad one. */
async function catchUp(ctx: PlanContext, parent: EligibilityParent, additions: ReleaseMembers) {
  const budget = walkBudget(ctx.bounds, ctx.nowMs);
  const walked = await walkHistory(walkContext(ctx), { start: parent, stopAtSummary: true, budget });
  const notes = walked.notes.map((note) => warn('ELIGIBILITY_HEAD_REFUSED', note));
  addMembers(walked.members, additions);
  const end = walked.end;
  if (end.kind === 'first') return withWarnings(buildPlan(ctx, walked.members, 0), notes);
  if (end.kind !== 'summary') {
    const message = `catch-up stopped (${endWhy(end)}); the release carries no index; ${BACKFILL_HINT}`;
    return noField([...notes, warn('ELIGIBILITY_CATCH_UP_INCOMPLETE', message)]);
  }
  return withWarnings(await onSummary(ctx, end, walked.members, budget), notes);
}

type MetRelease = { id: SiteReleaseId; record: SiteReleaseRecord; summary: MetSummary };

/** The summary a catch-up met: reused when whole, else records only from that release on. */
async function onSummary(ctx: PlanContext, end: MetRelease, members: ReleaseMembers, budget: WalkBudget) {
  const summary = end.summary;
  if (summary.kind === 'malformed') {
    const message = `release ${end.id} has a malformed eligibility field (${summary.why}); no field is written`;
    return noField([warn('ELIGIBILITY_PARENT_MALFORMED', message)]);
  }
  const met = summary.kind === 'head' ? { epoch: summary.head.epoch, root: summary.head.root } : summary.field;
  if (met.root) {
    const merged = await mergeOnto(ctx, { digest: met.root, epoch: met.epoch }, members);
    if (merged.ok) return merged.plan;
    const unusable = { epoch: met.epoch, reason: 'damaged_base' as const, why: merged.why };
    return recordsFrom(ctx, end, members, budget, unusable);
  }
  const reason = (met as RootlessField).unindexed;
  return recordsFrom(ctx, end, members, budget, { epoch: met.epoch, reason, why: `release ${end.id} has no root` });
}

/** Records only from the release whose summary cannot be reused, to the first release (the reuse rule). */
async function recordsFrom(
  ctx: PlanContext,
  end: { id: SiteReleaseId; record: SiteReleaseRecord },
  members: ReleaseMembers,
  budget: WalkBudget,
  met: { epoch: number; reason: UnindexedReason; why: string },
): Promise<EligibilityPlan> {
  const walked = await walkHistory(walkContext(ctx), { start: end, stopAtSummary: false, budget });
  if (walked.end.kind !== 'first') {
    const message = `${met.why}; catch-up stopped (${endWhy(walked.end)}); ${BACKFILL_HINT}`;
    return rootless(met.epoch, met.reason, [warn('ELIGIBILITY_CATCH_UP_INCOMPLETE', message)]);
  }
  addMembers(walked.members, members);
  return buildPlan(ctx, walked.members, met.epoch);
}

/** A parent whose field names no usable root: no field (malformed), or its rootless field copied. */
function withoutRoot(base: Exclude<Base, { kind: 'root' | 'none' }>, warnings: EligibilityWarning[]) {
  if (base.kind === 'malformed') {
    const message = `the parent's eligibility field is malformed (${base.why}); no field is written`;
    return noField([...warnings, warn('ELIGIBILITY_PARENT_MALFORMED', message)]);
  }
  const message = `the parent carries no root (${base.reason}); this release carries none either; ${BACKFILL_HINT}`;
  return rootless(base.epoch, base.reason, [...warnings, warn('ELIGIBILITY_UNINDEXED', message)]);
}

/** The plan of a new release, from the release its `parent` names. */
async function planFor(ctx: PlanContext, request: EligibilityRequest): Promise<EligibilityPlan> {
  const additions = releaseMembers(ctx.channel, request.release, request.entries);
  const parent = request.parent;
  if (parent === null) return buildPlan(ctx, additions, 0);
  const warnings: EligibilityWarning[] = [];
  const base = await parentBase(ctx, parent, warnings);
  if (base.kind === 'malformed' || base.kind === 'rootless') return withoutRoot(base, warnings);
  const plan =
    base.kind === 'root' ? await onRoot(ctx, parent, base, additions) : await catchUp(ctx, parent, additions);
  return withWarnings(plan, warnings);
}

/** The planner of one site's store. */
export function eligibilityPlanner(deps: PlannerDeps) {
  const planEligibility = (request: EligibilityRequest) => planFor({ ...deps, channel: request.channel }, request);
  return { planEligibility };
}

function withWarnings(plan: EligibilityPlan, first: readonly EligibilityWarning[]): EligibilityPlan {
  return first.length ? { ...plan, warnings: [...first, ...plan.warnings] } : plan;
}

function endWhy(end: { kind: string; why?: string }): string {
  return end.why ?? end.kind;
}

/** The record key of a channel's content release (for the planner's reader). */
export const contentEntriesKey = (channel: Channel, id: string): string =>
  contentReleaseKey(id as `cr_${string}`, channelPrefix(channel));
