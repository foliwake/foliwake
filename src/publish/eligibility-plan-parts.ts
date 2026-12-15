// The shared parts of the eligibility plan (design §6): its types, the canonical build of whole sets, and the
// merge of new members into an existing root, reading the shards the merge asks for. Nothing is written here.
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

import { type CodeFacts, type ReleaseMembers, asAdditions } from './eligibility-members.js';
import { sha256Hex } from '@foliwake/versioned-repository/canonical';
import { reportStoreIntegrityFailure } from '@foliwake/versioned-repository/store';

import { readRoot, readShardBytes } from './eligibility-reads.js';
import {
  LATE,
  type WalkBounds,
  type WalkBudget,
  type WalkContext,
  beforeDeadline,
  inTime,
} from './eligibility-walk.js';
import type { ContentReleaseRecord, SiteReleaseId, SiteReleaseRecord } from './records.js';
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
  /** Its content release, when the writer holds it already (else read once); checked against its id. */
  content?: ContentReleaseRecord;
}

export interface EligibilityRequest {
  channel: Channel;
  parent: EligibilityParent | null;
  /** The new release's code and content facts (`code_release`, `preview_update`, `content_release`). */
  release: CodeFacts & Pick<SiteReleaseRecord, 'content_release'>;
  /** The content release the new release names; it must hash to `release.content_release`. */
  content: ContentReleaseRecord;
}

export interface PlannerDeps {
  store: Store;
  site: string;
  nowMs: () => number;
  bounds: WalkBounds;
  forEachBounded: <T>(items: readonly T[], fn: (item: T) => Promise<void>) => Promise<void>;
  /** A committed content release of the channel (the parent's), read through the operation's record reader. */
  readContent: (channel: Channel, id: string) => Promise<unknown>;
}

/**
 * The site and channel a plan is for, over the planner's dependencies, and the bounds of everything it may walk
 * or read beyond the parent's own root: one budget, started when the plan starts.
 */
export type PlanContext = PlannerDeps & { channel: Channel; budget: WalkBudget };

export type MergeOutcome = { ok: true; plan: EligibilityPlan } | { ok: false; why: string; late?: boolean };

const TIME_BOUND = 'the catch-up ran past its time bound';

/** `work` within the budget's deadline when there is a budget (a catch-up), else as it is. */
/** `start()` within the budget's deadline when there is a budget (a catch-up): not started once it has passed. */
const timed = <T>(budget: WalkBudget | undefined, start: () => Promise<T>) =>
  budget ? beforeDeadline(budget, start) : start();

const stillInTime = (budget: WalkBudget | undefined) => (budget ? inTime(budget) : undefined);

export const BACKFILL_HINT = 'run `foliwake eligibility backfill` to index this history';

export const warn = (code: string, message: string): EligibilityWarning => ({ code, message });

export const fromDiagnostics = (list: readonly EligibilityDiagnostic[]): EligibilityWarning[] =>
  list.map((item) => warn(item.code, item.message));

export const rootless = (epoch: number, reason: UnindexedReason, warnings: EligibilityWarning[]): EligibilityPlan => ({
  field: { epoch, unindexed: reason },
  pieces: [],
  warnings,
});

export const noField = (warnings: EligibilityWarning[]): EligibilityPlan => ({ field: null, pieces: [], warnings });

export function withWarnings(plan: EligibilityPlan, first: readonly EligibilityWarning[]): EligibilityPlan {
  return first.length ? { ...plan, warnings: [...first, ...plan.warnings] } : plan;
}

export const endWhy = (end: { kind: string; why?: string }): string => end.why ?? end.kind;

export const walkContext = (ctx: PlanContext): WalkContext => ({
  store: ctx.store,
  site: ctx.site,
  channel: ctx.channel,
});

/** The canonical index of whole sets (a first release, a rebuild, a catch-up from the first release). */
export function buildPlan(ctx: PlanContext, members: ReleaseMembers, epoch: number): EligibilityPlan {
  const built = buildEligibilityIndex({ site: ctx.site, channel: ctx.channel, sets: members });
  if (built.status === 'overflow') return rootless(epoch, 'overflow', fromDiagnostics(built.diagnostics));
  const field = { epoch, root: built.root.digest };
  return { field, pieces: [...built.shards, built.root], warnings: fromDiagnostics(built.warnings) };
}

/** True when `bytes` hash to `digest` (a shard is stored under the SHA-256 of its bytes). */
const isBytesOf = (bytes: Uint8Array, digest: Digest): boolean => `sha256:${sha256Hex(bytes)}` === digest;

/** Loads shards by digest into `into`; returns what could not be loaded (missing, oversize, damaged, late). */
async function loadShards(
  ctx: PlanContext,
  digests: readonly Digest[],
  into: Map<string, Uint8Array>,
  budget?: WalkBudget,
) {
  const failures: string[] = [];
  await ctx.forEachBounded(digests, async (digest) => {
    const read = await timed(budget, () => readShardBytes(ctx.store, ctx.channel, digest, stillInTime(budget)));
    if (read === LATE || read.status === 'late') failures.push(TIME_BOUND);
    else if (read.status === 'ok' && isBytesOf(read.bytes, digest)) into.set(digest, read.bytes);
    else {
      // Reported as soon as it is found, whatever a sibling read's lateness makes of the merge.
      reportStoreIntegrityFailure(ctx.store);
      const why = read.status === 'ok' ? 'not the bytes of its digest' : read.status;
      failures.push(`shard ${digest} is ${why}`);
    }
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

/**
 * Merges `additions` into the root at `digest`, reading the shards the merge asks for. With a budget (a
 * catch-up) every read is bounded by its deadline; one that is late gives `late`.
 */
async function mergeInto(
  ctx: PlanContext,
  base: { digest: Digest; epoch: number },
  additions: ReleaseMembers,
  budget?: WalkBudget,
): Promise<MergeOutcome> {
  const read = await timed(budget, () => readRoot(ctx.store, ctx.site, ctx.channel, base.digest, stillInTime(budget)));
  if (read === LATE || (!read.ok && read.late)) return { ok: false, why: TIME_BOUND, late: true };
  if (!read.ok) return { ok: false, why: read.why };
  const root: EligibilityRoot = read.root;
  const shards = new Map<string, Uint8Array>();
  // Each round loads every shard the merge named; a second round needs at most the rest of a split.
  for (let round = 0; round < 3; round += 1) {
    const merged = mergeEligibilityIndex({ base: root, additions: asAdditions(additions), shards });
    const outcome = mergePlan(merged, base.epoch);
    if (outcome) return outcome;
    const failures = await loadShards(ctx, (merged as { digests: Digest[] }).digests, shards, budget);
    if (failures.includes(TIME_BOUND)) return { ok: false, why: TIME_BOUND, late: true };
    if (failures.length) return { ok: false, why: failures.join('; ') };
  }
  return { ok: false, why: 'the merge kept asking for shards' };
}

/**
 * Merges `additions` into the root at `digest`. A root or shard that the parent names and that cannot be used
 * (missing, oversize, damaged, not the bytes of its digest) is damage of the store's committed objects: it is
 * reported as an integrity failure, so checks this process cached before it are made again (live-code.ts).
 */
export async function mergeOnto(
  ctx: PlanContext,
  base: { digest: Digest; epoch: number },
  additions: ReleaseMembers,
  budget?: WalkBudget,
): Promise<MergeOutcome> {
  const merged = await mergeInto(ctx, base, additions, budget);
  if (!merged.ok && !merged.late) reportStoreIntegrityFailure(ctx.store);
  return merged;
}

/**
 * A plan of a catch-up or a rebuild, accepted only before the deadline: past it, a plan with a root gives no
 * root (its epoch kept). The bound is the publish's, not the plan's: a slow store leaves the release unindexed.
 */
export function withinDeadline(plan: EligibilityPlan, budget: WalkBudget): EligibilityPlan {
  if (budget.nowMs() <= budget.deadline || !plan.field?.root) return plan;
  const warning = warn('ELIGIBILITY_CATCH_UP_INCOMPLETE', `${TIME_BOUND}; ${BACKFILL_HINT}`);
  return rootless(plan.field.epoch, 'damaged_base', [...plan.warnings, warning]);
}
