// Recording a commit (contract §3.5, §8.4), moved from index.ts: after the CAS applied, one SQLite
// transaction moves the intent to `committed` and `invalidation_pending` and queues its refresh rows for
// the caches decided before the CAS; the first purges run at once. A preview, or a live commit decided
// with no cache, is done at once.
import type { IntentInvalidation, InvalidationRow, PublishIntent } from './db.js';
import { required } from './facts.js';
import type { PublisherCore } from './publisher-core.js';
import type { PublishResult } from './publisher-types.js';
import { type createRowRunner, purgerTarget } from './refresh-rows.js';
import type { PublisherSteps } from './step-types.js';

/** The publisher's caches, and the refresh rows it runs for them (refresh-rows.ts). */
export type CacheDecision = Pick<
  ReturnType<typeof createRowRunner>,
  'activeMembers' | 'hasSeveralCaches' | 'isSinglePurge' | 'finalDueAt' | 'processRows'
> & {
  /** The target a live commit records before its CAS (null: no cache). */
  activeTarget: string | null;
};

/**
 * The refresh, owed to the caches configured now. The whole decision is made anew: nothing of an earlier one stays
 * beside it.
 */
export function decideCaches(
  invalidation: IntentInvalidation,
  {
    activeTarget,
    activeMembers,
    hasSeveralCaches,
  }: Pick<CacheDecision, 'activeTarget' | 'activeMembers' | 'hasSeveralCaches'>,
): IntentInvalidation {
  const { cache: _cache, caches: _caches, ...scope } = invalidation;
  return {
    ...scope,
    cache: activeTarget,
    ...(hasSeveralCaches ? { caches: activeMembers.map(purgerTarget) } : {}),
  };
}

/** Commits with nothing to purge: done at once. */
export function commitAtOnce(
  { db, ts }: PublisherCore,
  { progress, result }: Pick<PublisherSteps, 'progress' | 'result'>,
) {
  // Live commit whose CAS was decided with no cache configured: nothing to purge now, and
  // nothing may be queued for a cache configured later (a cache connected
  // after the commit only ever fetches the committed release). Done at once;
  // the paths stay recorded on the intent for the audit.
  async function commitWithoutCache(
    intent: PublishIntent,
    { superseded = false }: { superseded?: boolean } = {},
  ): Promise<PublishResult> {
    const at = ts();
    db.transaction(() => {
      intent.invalidation = { ...required(intent.invalidation, 'invalidation', intent), state: 'not_required' };
      db.saveIntent(intent, at, 'committed', superseded ? 'committed; later superseded by another release' : null);
      db.saveIntent(intent, at, 'done');
    });
    progress(intent, 'committed');
    progress(intent, 'done');
    return result(required(db.loadIntent(intent.operation_id), 'stored intent', intent), { state: 'done' });
  }

  // Preview commit: nothing to purge (preview is no-store), so done at once.
  async function commitPreview(
    intent: PublishIntent,
    { superseded = false }: { superseded?: boolean } = {},
  ): Promise<PublishResult> {
    const at = ts();
    db.transaction(() => {
      intent.invalidation = { urls: [], all_html: false, state: 'not_required', attempts: 0 };
      db.saveIntent(intent, at, 'committed', superseded ? 'committed; later superseded by another preview' : null);
      db.saveIntent(intent, at, 'done');
    });
    progress(intent, 'committed');
    progress(intent, 'done');
    return result(required(db.loadIntent(intent.operation_id), 'stored intent', intent), { state: 'done' });
  }

  return { commitWithoutCache, commitPreview };
}

type CommitRecordSteps = Pick<PublisherSteps, 'progress' | 'result'> & CacheDecision & ReturnType<typeof commitAtOnce>;

/** commit: the committed state, the queued refresh rows and the first purges, in one place. */
export function commitRecord({ db, ts, nowMs }: PublisherCore, steps: CommitRecordSteps) {
  const { progress, result, commitWithoutCache, commitPreview } = steps;
  const { activeMembers, hasSeveralCaches, isSinglePurge, finalDueAt, processRows } = steps;

  // The caches a commit queues refreshes for: as decided before its CAS. With no decision on record, a
  // site with several caches owes all of them; otherwise one row with no target, as ever.
  function refreshTargetsOf(invalidation: IntentInvalidation): Array<string | null> {
    if (invalidation.caches) return invalidation.caches;
    if (invalidation.cache === undefined && hasSeveralCaches) return activeMembers.map(purgerTarget);
    return [invalidation.cache ?? null];
  }

  async function commit(
    intent: PublishIntent,
    { superseded = false }: { superseded?: boolean } = {},
  ): Promise<PublishResult> {
    if (intent.channel === 'preview') return commitPreview(intent, { superseded });
    // The decision stored before the CAS, not this publisher's configuration:
    // null — no cache was configured, nothing is queued; a target — rows are
    // queued for that cache (kept pending while no cache is configured now);
    // absent — an intent from before the decision was stored: queued with no
    // target, treated as a real cache's refresh (never assumed not required).
    const decision = required(intent.invalidation, 'invalidation', intent).cache;
    if (decision === null) return commitWithoutCache(intent, { superseded });
    const targets = refreshTargetsOf(required(intent.invalidation, 'invalidation', intent));
    const at = ts();
    const nowValue = nowMs();
    db.transaction(() => {
      const invalidation: IntentInvalidation = {
        ...required(intent.invalidation, 'invalidation', intent),
        state: 'pending',
      };
      intent.invalidation = invalidation;
      db.saveIntent(intent, at, 'committed', superseded ? 'committed; later superseded by another release' : null);
      for (const target of targets) {
        if (!isSinglePurge(target)) {
          db.enqueueInvalidation({
            operationId: intent.operation_id,
            phase: 'immediate',
            urls: invalidation.urls,
            allHtml: invalidation.all_html,
            allMutable: invalidation.all_mutable === true,
            dueAt: nowValue,
            target,
          });
        }
        db.enqueueInvalidation({
          operationId: intent.operation_id,
          phase: 'final',
          urls: invalidation.urls,
          allHtml: invalidation.all_html,
          allMutable: invalidation.all_mutable === true,
          dueAt: finalDueAt(target, nowValue),
          target,
        });
      }
      db.saveIntent(intent, at, 'invalidation_pending');
    });
    const finalAt = Math.max(...targets.map((target) => finalDueAt(target, nowValue)));
    progress(intent, 'committed', { committedAt: nowValue, finalDueAt: finalAt });
    progress(intent, 'purging');
    const isFirst = (row: InvalidationRow) => row.phase === 'immediate' || isSinglePurge(row.target);
    const isDueNow = (row: InvalidationRow) => isFirst(row) && row.state === 'pending' && row.due_at <= nowValue;
    await processRows(db.invalidationsFor(intent.operation_id).filter(isDueNow));
    const fresh = required(db.loadIntent(intent.operation_id), 'stored intent', intent);
    if (fresh.state === 'done') progress(intent, 'done');
    return result(fresh, { state: fresh.state === 'done' ? 'done' : 'committed' });
  }

  return { commit };
}
