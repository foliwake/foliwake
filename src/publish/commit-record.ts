// Recording a commit (contract §3.5, §8.4), moved from index.ts: after the CAS applied, one SQLite
// transaction moves the intent to `committed` and `invalidation_pending` and queues its refresh rows for
// the caches decided before the CAS; the first purges run at once. A preview, or a live commit decided
// with no cache, is done at once.
import type { InvalidationRow, PublishIntent } from './db.js';
import { required } from './facts.js';
import type { PublisherCore } from './publisher-core.js';
import type { PublishResult } from './publisher-types.js';
import { type CacheDecision, refreshQueue } from './refresh-queue.js';
import type { PublisherSteps } from './step-types.js';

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
  const { isSinglePurge, processRows } = steps;
  const queue = refreshQueue(db, nowMs, steps);

  async function commit(
    intent: PublishIntent,
    { superseded = false }: { superseded?: boolean } = {},
  ): Promise<PublishResult> {
    if (intent.channel === 'preview') return commitPreview(intent, { superseded });
    // The decision stored before the CAS, not this publisher's configuration:
    // null — no cache was configured, nothing is queued; a target — rows are
    // queued for that cache (kept pending while no cache is configured now);
    // absent — a recovery's purge, or an intent from before the decision was
    // stored: a real cache's refresh (never assumed not required), owed to the
    // caches configured now, or queued with no target until one is.
    const invalidation = queue.decided(required(intent.invalidation, 'invalidation', intent));
    if (invalidation.cache === null) return commitWithoutCache(intent, { superseded });
    const at = ts();
    const nowValue = nowMs();
    const finalAt = db.transaction(() => {
      intent.invalidation = { ...invalidation, state: 'pending' };
      db.saveIntent(intent, at, 'committed', superseded ? 'committed; later superseded by another release' : null);
      const lastDueAt = queue.enqueue(intent.operation_id, invalidation, nowValue);
      db.saveIntent(intent, at, 'invalidation_pending');
      return lastDueAt;
    });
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
