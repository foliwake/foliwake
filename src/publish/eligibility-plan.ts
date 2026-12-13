// The eligibility index of a new site release, planned (design §6): the base from the release its `parent`
// names, by the precedence of §6.3; the merge of what this release adds; a rebuild from records when the
// base is broken (§6.6); a bounded catch-up when the parent carries no summary (§6.5). Nothing is written
// here: the plan lists the pieces to upload (shards, then the root) and the field to put in the release.
// Never partial: whatever cannot be completed gives a field without a root, or no field.
import type { Digest, UnindexedReason } from '@foliwake/release-formats/eligibility';
import { reportStoreIntegrityFailure } from '@foliwake/versioned-repository/store';

import { catchUp, recordsOnlyFromParent } from './eligibility-catchup.js';
import { type ReleaseMembers, addMembers, releaseMembers, withoutKnown } from './eligibility-members.js';
import {
  type EligibilityParent,
  type EligibilityPlan,
  type EligibilityRequest,
  type EligibilityWarning,
  type PlanContext,
  type PlannerDeps,
  BACKFILL_HINT,
  buildPlan,
  endWhy,
  mergeOnto,
  noField,
  rootless,
  walkContext,
  warn,
  withWarnings,
  withinDeadline,
} from './eligibility-plan-parts.js';
import { type HeadRead, fieldOf, readHead } from './eligibility-reads.js';
import {
  LATE,
  beforeDeadline,
  entriesOf,
  hashesTo,
  inTime,
  reachedFirst,
  walkBudget,
  walkHistory,
} from './eligibility-walk.js';
import { type Channel, type SiteReleaseId, channelPrefix, contentReleaseKey } from './records.js';

export type {
  EligibilityParent,
  EligibilityPlan,
  EligibilityRequest,
  EligibilityWarning,
  PlannerDeps,
} from './eligibility-plan-parts.js';

/** The base of §6.3: a root (from the field or a head record), a rootless field, none, or a malformed field. */
type Base =
  | { kind: 'root'; digest: Digest; epoch: number }
  | { kind: 'rootless'; epoch: number; reason: UnindexedReason }
  | { kind: 'none' }
  | { kind: 'refused'; why: string }
  | { kind: 'late'; why: string }
  | { kind: 'malformed'; why: string };

type RootBase = Extract<Base, { kind: 'root' }>;
type RootlessField = { epoch: number; unindexed: UnindexedReason };

/**
 * The members of the parent release itself, which its own sets already hold (§6.3 step 4). Only a filter:
 * null when the parent's entries are malformed, and then nothing is filtered out.
 */
async function parentMembers(ctx: PlanContext, parent: EligibilityParent): Promise<ReleaseMembers | null> {
  const id = parent.record.content_release;
  const content = parent.content ?? (await ctx.readContent(ctx.channel, id));
  // Only a record that is exactly the parent's content release may hide a candidate; another is store damage.
  if (!hashesTo(content, id)) {
    reportStoreIntegrityFailure(ctx.store);
    return null;
  }
  return releaseMembers(ctx.channel, parent.record, entriesOf(content));
}

/** §6.3, the precedence table. A head record never overrides a root in a field (Q10). */
async function parentBase(ctx: PlanContext, parent: EligibilityParent, warnings: EligibilityWarning[]) {
  const own = fieldOf(parent.record);
  if (own.kind === 'malformed') return { kind: 'malformed', why: own.why } satisfies Base;
  if (own.kind === 'field' && own.field.root) {
    return { kind: 'root', digest: own.field.root, epoch: own.field.epoch } satisfies Base;
  }
  const head = await parentHead(ctx, parent.id);
  if (!head.ok && head.late && own.kind !== 'field') return { kind: 'late', why: head.why } satisfies Base;
  if (!head.ok && !head.absent && !head.late) warnings.push(warn('ELIGIBILITY_HEAD_REFUSED', head.why));
  if (own.kind === 'field') return rootlessBase(own.field as RootlessField, head, warnings);
  if (head.ok) return { kind: 'root', digest: head.head.root, epoch: head.head.epoch } satisfies Base;
  // A head record that is there and refused is an unusable summary of the parent: records only, epoch unknown.
  if (!head.absent) return { kind: 'refused', why: head.why } satisfies Base;
  return { kind: 'none' } satisfies Base;
}

/** The parent's head record, read within the plan's deadline (a late read is `late`, never `absent`). */
async function parentHead(ctx: PlanContext, id: SiteReleaseId): Promise<HeadRead> {
  const read = await beforeDeadline(ctx.budget, () =>
    readHead(ctx.store, ctx.site, ctx.channel, id, inTime(ctx.budget)),
  );
  return read === LATE ? { ok: false, absent: false, late: true, why: 'the catch-up ran past its time bound' } : read;
}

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
async function rebuild(
  ctx: PlanContext,
  parent: EligibilityParent,
  additions: ReleaseMembers,
  base: RootBase,
  why: string,
) {
  const budget = ctx.budget;
  const walked = await walkHistory(walkContext(ctx), { start: parent, stopAtSummary: false, budget });
  if (!reachedFirst(walked)) {
    const stopped = endWhy(walked.contentFailure ?? walked.end);
    const message = `${why}; the rebuild stopped (${stopped}); ${BACKFILL_HINT}`;
    return rootless(base.epoch, 'damaged_base', [warn('ELIGIBILITY_INDEX_DAMAGED', message)]);
  }
  addMembers(walked.members, additions);
  const damaged = warn('ELIGIBILITY_INDEX_DAMAGED', `${why}; rebuilt from the release records`);
  return withinDeadline(withWarnings(buildPlan(ctx, walked.members, base.epoch), [damaged]), budget);
}

/**
 * A parent with a root: merge what this release adds that the parent does not list itself. A release that keeps
 * the parent's content release (a code promotion or rollback) adds its code only.
 */
async function onRoot(ctx: PlanContext, request: EligibilityRequest, base: RootBase, additions: ReleaseMembers) {
  const parent = request.parent!;
  const sameContent = request.release.content_release === parent.record.content_release;
  const known = sameContent ? null : await parentMembers(ctx, parent);
  const candidates = sameContent ? codeOnly(additions) : known ? withoutKnown(additions, known) : additions;
  const merged = await mergeOnto(ctx, base, candidates);
  if (merged.ok) return merged.plan;
  return rebuild(ctx, parent, additions, base, merged.why);
}

/** The code additions alone: the media of a kept content release are the parent's already. */
function codeOnly(additions: ReleaseMembers): ReleaseMembers {
  return Object.fromEntries(
    Object.entries(additions).map(([set, list]) => [set, set === 'code' ? list : []]),
  ) as ReleaseMembers;
}

/** A parent whose field names no usable root: no field (malformed, or its head record late), or its rootless field. */
function withoutRoot(base: Exclude<Base, { kind: 'root' | 'none' | 'refused' }>, warnings: EligibilityWarning[]) {
  if (base.kind === 'late') {
    const late = "the parent's head record was not read within the catch-up's time bound";
    const message = `${late}; no field is written; ${BACKFILL_HINT}`;
    return noField([...warnings, warn('ELIGIBILITY_CATCH_UP_INCOMPLETE', message)]);
  }
  if (base.kind === 'malformed') {
    const message = `the parent's eligibility field is malformed (${base.why}); no field is written`;
    return noField([...warnings, warn('ELIGIBILITY_PARENT_MALFORMED', message)]);
  }
  const message = `the parent carries no root (${base.reason}); this release carries none either; ${BACKFILL_HINT}`;
  return rootless(base.epoch, base.reason, [...warnings, warn('ELIGIBILITY_UNINDEXED', message)]);
}

/**
 * What the new release adds, from the content release it names. The writer built or read that record; one that
 * does not hash to the named id, or is malformed, is never a source of members: a caller error, or store damage
 * when it is the parent's stored record.
 */
function additionsOf(ctx: PlanContext, request: EligibilityRequest): ReleaseMembers {
  if (!hashesTo(request.content, request.release.content_release)) {
    // The parent's own content, read from the store (a code promotion keeps it), is store damage: reported.
    if (isParentContent(request)) reportStoreIntegrityFailure(ctx.store);
    throw new TypeError("eligibility: the content given is not the new release's content release");
  }
  const additions = releaseMembers(ctx.channel, request.release, entriesOf(request.content));
  if (additions === null) throw new TypeError('eligibility: the new release lists malformed entries');
  return additions;
}

/** The new release keeps its parent's content release, and the record given is the parent's stored one. */
function isParentContent(request: EligibilityRequest): boolean {
  const parent = request.parent;
  if (parent === null || request.content !== parent.content) return false;
  return request.release.content_release === parent.record.content_release;
}

/** The plan of a new release, from the release its `parent` names. */
async function planFor(ctx: PlanContext, request: EligibilityRequest): Promise<EligibilityPlan> {
  const additions = additionsOf(ctx, request);
  const parent = request.parent;
  if (parent === null) return buildPlan(ctx, additions, 0);
  const warnings: EligibilityWarning[] = [];
  const base = await parentBase(ctx, parent, warnings);
  if (base.kind === 'malformed' || base.kind === 'rootless' || base.kind === 'late') return withoutRoot(base, warnings);
  return withWarnings(await planOnBase(ctx, request, base, additions), warnings);
}

/** The plan on a parent with a root, a refused head record, or no summary at all. */
async function planOnBase(ctx: PlanContext, request: EligibilityRequest, base: Base, additions: ReleaseMembers) {
  const parent = request.parent!;
  if (base.kind === 'root') return onRoot(ctx, request, base, additions);
  if (base.kind === 'refused') return recordsOnlyFromParent(ctx, parent, additions, base.why);
  return catchUp(ctx, parent, additions);
}

/** The planner of one site's store. */
export function eligibilityPlanner(deps: PlannerDeps) {
  const planEligibility = (request: EligibilityRequest) => {
    const budget = walkBudget(deps.bounds, deps.nowMs);
    return planFor({ ...deps, channel: request.channel, budget }, request);
  };
  return { planEligibility };
}

/** The record key of a channel's content release (for the planner's reader). */
export const contentEntriesKey = (channel: Channel, id: string): string =>
  contentReleaseKey(id as `cr_${string}`, channelPrefix(channel));
