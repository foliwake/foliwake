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
import { readRoot, readShardBytes } from './eligibility-reads.js';
import type { WalkBounds, WalkContext } from './eligibility-walk.js';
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

/** The site and channel a plan is for, over the planner's dependencies. */
export type PlanContext = PlannerDeps & { channel: Channel };

export type MergeOutcome = { ok: true; plan: EligibilityPlan } | { ok: false; why: string };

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

/** Loads shards by digest into `into`; returns what could not be loaded (missing, oversize, damaged). */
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
export async function mergeOnto(
  ctx: PlanContext,
  base: { digest: Digest; epoch: number },
  additions: ReleaseMembers,
): Promise<MergeOutcome> {
  const read = await readRoot(ctx.store, ctx.site, ctx.channel, base.digest);
  if (!read.ok) return { ok: false, why: read.why };
  const root: EligibilityRoot = read.root;
  const shards = new Map<string, Uint8Array>();
  // Each round loads every shard the merge named; a second round needs at most the rest of a split.
  for (let round = 0; round < 3; round += 1) {
    const merged = mergeEligibilityIndex({ base: root, additions: asAdditions(additions), shards });
    const outcome = mergePlan(merged, base.epoch);
    if (outcome) return outcome;
    const failures = await loadShards(ctx, (merged as { digests: Digest[] }).digests, shards);
    if (failures.length) return { ok: false, why: failures.join('; ') };
  }
  return { ok: false, why: 'the merge kept asking for shards' };
}
