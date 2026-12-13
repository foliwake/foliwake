// The eligibility index of a new site release, planned (design §6): the base from the release its `parent`
// names, by the precedence of §6.3; the merge of what this release adds; a rebuild from records when the
// base is broken (§6.6); a bounded catch-up when the parent carries no summary (§6.5). Nothing is written
// here: the plan lists the pieces to upload (shards, then the root) and the field to put in the release.
// Never partial: whatever cannot be completed gives a field without a root, or no field.
import type { Digest, UnindexedReason } from '@foliwake/release-formats/eligibility';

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
import { hashesTo, reachedFirst, walkBudget, walkHistory } from './eligibility-walk.js';
import { type Channel, type ContentReleaseRecord, channelPrefix, contentReleaseKey } from './records.js';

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
  // Only a record that is exactly the parent's content release may hide a candidate.
  if (!hashesTo(content, id)) return null;
  return releaseMembers(ctx.channel, parent.record, (content as ContentReleaseRecord).entries);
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
  // A head record that is there and refused is an unusable summary of the parent: records only, epoch unknown.
  if (!head.absent) return { kind: 'refused', why: head.why } satisfies Base;
  return { kind: 'none' } satisfies Base;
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
  const budget = walkBudget(ctx.bounds, ctx.nowMs);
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

/** A parent with a root: merge what this release adds that the parent does not list itself. */
async function onRoot(ctx: PlanContext, parent: EligibilityParent, base: RootBase, additions: ReleaseMembers) {
  const known = await parentMembers(ctx, parent);
  const candidates = known ? withoutKnown(additions, known) : additions;
  const merged = await mergeOnto(ctx, base, candidates);
  if (merged.ok) return merged.plan;
  return rebuild(ctx, parent, additions, base, merged.why);
}

/** A parent whose field names no usable root: no field (malformed), or its rootless field copied. */
function withoutRoot(base: Exclude<Base, { kind: 'root' | 'none' | 'refused' }>, warnings: EligibilityWarning[]) {
  if (base.kind === 'malformed') {
    const message = `the parent's eligibility field is malformed (${base.why}); no field is written`;
    return noField([...warnings, warn('ELIGIBILITY_PARENT_MALFORMED', message)]);
  }
  const message = `the parent carries no root (${base.reason}); this release carries none either; ${BACKFILL_HINT}`;
  return rootless(base.epoch, base.reason, [...warnings, warn('ELIGIBILITY_UNINDEXED', message)]);
}

/** What the new release adds; its own entries are built by the writer, so malformed ones are a caller error. */
function additionsOf(ctx: PlanContext, request: EligibilityRequest): ReleaseMembers {
  const additions = releaseMembers(ctx.channel, request.release, request.entries);
  if (additions === null) throw new TypeError('eligibility: the new release lists malformed entries');
  return additions;
}

/** The plan of a new release, from the release its `parent` names. */
async function planFor(ctx: PlanContext, request: EligibilityRequest): Promise<EligibilityPlan> {
  const additions = additionsOf(ctx, request);
  const parent = request.parent;
  if (parent === null) return buildPlan(ctx, additions, 0);
  const warnings: EligibilityWarning[] = [];
  const base = await parentBase(ctx, parent, warnings);
  if (base.kind === 'malformed' || base.kind === 'rootless') return withoutRoot(base, warnings);
  return withWarnings(await planOnBase(ctx, parent, base, additions), warnings);
}

/** The plan on a parent with a root, a refused head record, or no summary at all. */
async function planOnBase(ctx: PlanContext, parent: EligibilityParent, base: Base, additions: ReleaseMembers) {
  if (base.kind === 'root') return onRoot(ctx, parent, base, additions);
  if (base.kind === 'refused') return recordsOnlyFromParent(ctx, parent, additions, base.why);
  return catchUp(ctx, parent, additions);
}

/** The planner of one site's store. */
export function eligibilityPlanner(deps: PlannerDeps) {
  const planEligibility = (request: EligibilityRequest) => planFor({ ...deps, channel: request.channel }, request);
  return { planEligibility };
}

/** The record key of a channel's content release (for the planner's reader). */
export const contentEntriesKey = (channel: Channel, id: string): string =>
  contentReleaseKey(id as `cr_${string}`, channelPrefix(channel));
