// Which caches a refresh is owed to, and its rows in the queue: one for each cache and phase. A publication decides it
// before its write of live; a refresh queued while no cache was configured is given its caches once, before any of it
// runs, so what one cache answers never settles what another one is owed.
import type { IntentInvalidation, InvalidationPhase, InvalidationRow, PublisherDatabase } from './db.js';
import { parseUrlList } from './db.js';
import type { OperationId } from './records.js';
import { type createRowRunner, purgerTarget } from './refresh-rows.js';

/** The publisher's caches, and the refresh rows it runs for them (refresh-rows.ts). */
export type CacheDecision = Pick<
  ReturnType<typeof createRowRunner>,
  'activeMembers' | 'hasSeveralCaches' | 'hasCaches' | 'isSinglePurge' | 'finalDueAt' | 'processRows'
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

/** The targets of a decision; null: it names no cache, so its rows wait for one. */
const targetsOf = ({ cache, caches }: IntentInvalidation): Array<string | null> => caches ?? [cache ?? null];

export function refreshQueue(db: PublisherDatabase, nowMs: () => number, caches: CacheDecision) {
  const { hasCaches, isSinglePurge, finalDueAt } = caches;

  /** The decision on record; a refresh without one is owed to the caches configured now, and waits when none is. */
  function decided(invalidation: IntentInvalidation): IntentInvalidation {
    return invalidation.cache === undefined && hasCaches ? decideCaches(invalidation, caches) : invalidation;
  }

  /** Queues the phases of every cache a commit owes its refresh to; returns when the last one is due. */
  function enqueue(operationId: OperationId, invalidation: IntentInvalidation, now: number): number {
    const { urls, all_html: allHtml, all_mutable: allMutable = false } = invalidation;
    const targets = targetsOf(invalidation);
    for (const target of targets) {
      const add = (phase: InvalidationPhase, dueAt: number) =>
        db.enqueueInvalidation({ operationId, phase, urls, allHtml, allMutable, dueAt, target });
      if (!isSinglePurge(target)) add('immediate', now);
      add('final', finalDueAt(target, now));
    }
    return Math.max(...targets.map((target) => finalDueAt(target, now)));
  }

  /** One waiting refresh: its phases that are left, for each cache, at their time: the commit is long ago. */
  function nameOne(operationId: OperationId, waiting: readonly InvalidationRow[]): void {
    const intent = db.loadIntent(operationId);
    if (!intent?.invalidation) return;
    intent.invalidation = decideCaches(intent.invalidation, caches);
    db.saveIntentBody(intent);
    db.dropUnnamedInvalidations(operationId);
    const last = waiting.find((row) => row.phase === 'final');
    for (const target of targetsOf(intent.invalidation)) {
      const isSingle = isSinglePurge(target) && last !== undefined;
      for (const row of isSingle ? [last] : waiting) {
        db.enqueueInvalidation({
          operationId,
          phase: row.phase,
          urls: parseUrlList(row.urls),
          allHtml: row.all_html === 1,
          allMutable: row.all_mutable === 1,
          dueAt: isSingle ? Math.min(row.due_at, nowMs()) : row.due_at,
          target,
        });
      }
    }
  }

  /** Gives every refresh that names no cache its caches, all at once; without a cache they go on waiting. */
  function nameWaiting(): void {
    if (!hasCaches) return;
    const waiting = db.pendingInvalidations().filter((row) => row.target === null);
    if (waiting.length === 0) return;
    const operations = new Set(waiting.map((row) => row.operation_id));
    db.transaction(() => {
      for (const id of operations)
        nameOne(
          id,
          waiting.filter((row) => row.operation_id === id),
        );
    });
  }

  return { decided, enqueue, nameWaiting };
}
