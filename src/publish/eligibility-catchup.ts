// The catch-up of a parent that carries no summary (design §6.5): walk its records to the newest summary, or to
// the first release, within the publish's bounds, and build on that summary when it is whole. Past an unusable
// summary (no root, a root or shard that does not read, a refused head record) only records are used: nothing
// older is reused. The epoch is the summary's, else the newest valid field's met, else 0 at the first release.
// Never partial: a catch-up that did not read everything gives no root.
import type { UnindexedReason } from '@foliwake/release-formats/eligibility';

import { type ReleaseMembers, addMembers } from './eligibility-members.js';
import {
  type EligibilityParent,
  type EligibilityPlan,
  type PlanContext,
  BACKFILL_HINT,
  buildPlan,
  endWhy,
  mergeOnto,
  noField,
  rootless,
  walkContext,
  warn,
  withWarnings,
} from './eligibility-plan-parts.js';
import {
  type MetSummary,
  type WalkBudget,
  type WalkResult,
  pastDeadline,
  reachedFirst,
  walkBudget,
  walkHistory,
} from './eligibility-walk.js';
import type { SiteReleaseId, SiteReleaseRecord } from './records.js';

/** The release whose summary was met; `counted`: the walk that met it already counted it against the bound. */
type MetRelease = { id: SiteReleaseId; record: SiteReleaseRecord; summary: MetSummary; counted?: boolean };

/** What is known when a summary cannot be reused: its epoch when it has a valid one, and what to call it. */
type Unusable = { epoch: number | null; reason: UnindexedReason; why: string };

const incomplete = (why: string) => warn('ELIGIBILITY_CATCH_UP_INCOMPLETE', `${why}; ${BACKFILL_HINT}`);

/** No root: the rootless field when an epoch is known, else no field. */
function withoutIndex(epoch: number | null, reason: UnindexedReason, why: string): EligibilityPlan {
  return epoch === null ? noField([incomplete(why)]) : rootless(epoch, reason, [incomplete(why)]);
}

/** Records only from the release whose summary cannot be reused, to the first release (the reuse rule). */
async function recordsFrom(
  ctx: PlanContext,
  end: MetRelease,
  members: ReleaseMembers,
  budget: WalkBudget,
  met: Unusable,
) {
  const walked = await walkHistory(walkContext(ctx), {
    start: { id: end.id, record: end.record, counted: end.counted ?? true },
    stopAtSummary: false,
    budget,
  });
  const epoch = met.epoch ?? (walked.lineage === 'malformed' ? null : walked.lineage);
  if (!reachedFirst(walked)) {
    return withoutIndex(
      epoch,
      met.reason,
      `${met.why}; catch-up stopped (${endWhy(walked.contentFailure ?? walked.end)})`,
    );
  }
  if (walked.lineage === 'malformed' && met.epoch === null) {
    return noField([warn('ELIGIBILITY_PARENT_MALFORMED', `${met.why}; an older release has a malformed field`)]);
  }
  addMembers(walked.members, members);
  return buildPlan(ctx, walked.members, epoch ?? 0);
}

/** A summary with a root, met on the walk: merged into when it reads whole and in time, else records only. */
async function onRootSummary(
  ctx: PlanContext,
  end: MetRelease,
  met: { root: `sha256:${string}`; epoch: number },
  walked: WalkResult,
  budget: WalkBudget,
) {
  if (pastDeadline(budget)) return withoutIndex(met.epoch, 'damaged_base', 'catch-up ran past its time bound');
  const merged = await mergeOnto(ctx, { digest: met.root, epoch: met.epoch }, walked.members);
  if (pastDeadline(budget)) return withoutIndex(met.epoch, 'damaged_base', 'catch-up ran past its time bound');
  if (merged.ok) return merged.plan;
  return recordsFrom(ctx, end, walked.members, budget, { epoch: met.epoch, reason: 'damaged_base', why: merged.why });
}

/** The summary a catch-up met: reused when whole, else records only from that release on. */
async function onSummary(ctx: PlanContext, end: MetRelease, walked: WalkResult, budget: WalkBudget) {
  const summary = end.summary;
  if (summary.kind === 'malformed') {
    const message = `release ${end.id} has a malformed eligibility field (${summary.why}); no field is written`;
    return noField([warn('ELIGIBILITY_PARENT_MALFORMED', message)]);
  }
  const met = metOf(summary);
  if (walked.contentFailure) return withoutIndex(met.epoch, 'damaged_base', endWhy(walked.contentFailure));
  if (met.root) return onRootSummary(ctx, end, { root: met.root, epoch: met.epoch! }, walked, budget);
  const unusable = { epoch: met.epoch, reason: met.reason, why: met.why ?? `release ${end.id} has no root` };
  return recordsFrom(ctx, end, walked.members, budget, unusable);
}

/** The epoch, root and reason of a summary that is not malformed; a refused head record gives no epoch. */
function metOf(summary: Exclude<MetSummary, { kind: 'malformed' }>) {
  if (summary.kind === 'refused_head') {
    return { epoch: null, root: undefined, reason: 'damaged_base' as UnindexedReason, why: summary.why };
  }
  if (summary.kind === 'head') {
    return { epoch: summary.head.epoch, root: summary.head.root, reason: 'damaged_base' as UnindexedReason };
  }
  const field = summary.field;
  const reason: UnindexedReason = field.unindexed ?? 'damaged_base';
  return { epoch: field.epoch as number | null, root: field.root, reason, why: undefined as string | undefined };
}

/** A parent with no field and a head record that is there and refused: records only from the parent on. */
export async function recordsOnlyFromParent(
  ctx: PlanContext,
  parent: EligibilityParent,
  additions: ReleaseMembers,
  why: string,
) {
  const budget = walkBudget(ctx.bounds, ctx.nowMs);
  const start = { ...parent, summary: { kind: 'refused_head', why } as MetSummary, counted: false };
  return recordsFrom(ctx, start, additions, budget, { epoch: null, reason: 'damaged_base', why });
}

/** §6.5: the plan of a release whose parent has no field and no head record. */
export async function catchUp(ctx: PlanContext, parent: EligibilityParent, additions: ReleaseMembers) {
  const budget = walkBudget(ctx.bounds, ctx.nowMs);
  const walked = await walkHistory(walkContext(ctx), { start: parent, stopAtSummary: true, budget });
  addMembers(walked.members, additions);
  const end = walked.end;
  if (end.kind === 'summary') return onSummary(ctx, end, walked, budget);
  if (!reachedFirst(walked)) {
    const message = `catch-up stopped (${endWhy(walked.contentFailure ?? end)}); the release carries no index`;
    return noField([incomplete(message)]);
  }
  return withWarnings(buildPlan(ctx, walked.members, 0), []);
}
