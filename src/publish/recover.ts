// Recovery and status, moved from index.ts: recover() resolves the intents a crash left open and
// reconciles the store with this state database (§6.5, §6.6, §11); status() reports live, preview,
// the operations and the invalidations still pending per cache.
import type { OperationRow, PublishIntent } from './db.js';
import { required } from './facts.js';
import { type IntentFacts, parseIntentFacts } from './intent-facts.js';
import { refreshStands } from './purge-scope.js';
import { type CacheDecision, decideCaches } from './commit-record.js';
import { COMMITTED_STATES, toldWarnings } from './intent-lifecycle.js';
import { refuseUnconfirmed } from './live-writes.js';
import type { PublisherCore } from './publisher-core.js';
import type { SiteReleaseRecord } from './records.js';
import type {
  InvalidationRun,
  PublishResult,
  PublisherStatus,
  RecoverOptions,
  RecoverResult,
  StatusOptions,
} from './publisher-types.js';
import type { PendingForCache, Purger } from './purge-types.js';
import { type SiteReleaseId, PREVIEW_PREFIX, siteReleaseKey } from './records.js';
import type { PublisherSteps } from './step-types.js';
import { StoreError } from '../store/errors.js';

/** In `meta` of the state database: the operation of the one refresh of refreshForSitemaps. */
export const SITEMAP_REFRESH_KEY = 'sitemap_refresh';

export type ReconciliationSteps = Pick<PublisherSteps, 'readLiveRef' | 'newIntent' | 'result'> &
  Pick<CacheDecision, 'activeTarget' | 'activeMembers' | 'hasSeveralCaches'> & {
    commit: (intent: PublishIntent) => Promise<PublishResult>;
  };

function pendingByCache(db: PublisherCore['db']): PendingForCache[] {
  const byTarget = new Map<string | null, PendingForCache>();
  for (const row of db.pendingInvalidations()) {
    const entry = byTarget.get(row.target) ?? { target: row.target, pending: 0, attempts: 0, lastError: null };
    entry.pending += 1;
    entry.attempts = Math.max(entry.attempts, row.attempts);
    entry.lastError = row.last_error ?? entry.lastError;
    byTarget.set(row.target, entry);
  }
  return [...byTarget.values()];
}

/** §11 reconciliation of the store with this state database, and the pending invalidations per cache. */
export function reconciliation({ db, ts, readRecord }: PublisherCore, steps: ReconciliationSteps) {
  const { readLiveRef, newIntent, commit, result } = steps;

  const hasCache = steps.activeMembers.some((member) => member.after !== 'caches');

  /** Queues one refresh of everything that can change, for everything that was live up to `through`. */
  async function refreshWholeSite(
    through: SiteReleaseId,
    unexplained: SiteReleaseId[],
    message: string,
  ): Promise<PublishResult> {
    const intent = newIntent('recovery_purge', { requestedBy: 'recover' });
    intent.reconciled_through = through;
    intent.unexplained = unexplained;
    // Contract §8.4/§11: whether those releases were published with a cache is unknown here (fresh,
    // lost or restored database, another publisher's). The purge names the caches configured now, as a
    // publication does; with none (an app subscriber is none), commit() queues it with no target, as a real
    // cache's refresh (pending until a cache is configured). The intent commits in the same transaction as
    // its rows, so a repeat neither re-reconciles nor duplicates them.
    // query-index.md §5: recovery purges every mutable response (index JSON, sitemaps, negative 404s).
    const wholeSite = { urls: [], all_html: true, all_mutable: true, state: 'not_started' as const, attempts: 0 };
    intent.invalidation = hasCache ? decideCaches(wholeSite, steps) : wholeSite;
    db.saveIntent(intent, ts(), null, message);
    await commit(intent);
    return result(required(db.loadIntent(intent.operation_id), 'stored intent', intent));
  }

  /**
   * Once for each site and its state database: an engine before this one may have left another sitemap, or a 404, at any
   * address in a cache. Null: queued before, or not needed: there is no cache, or nothing was live yet.
   */
  async function refreshForSitemaps(): Promise<PublishResult | null> {
    if (!hasCache || db.getMeta(SITEMAP_REFRESH_KEY) !== null) return null;
    const live = await readLiveRef();
    if (!live) {
      db.setMeta(SITEMAP_REFRESH_KEY, 'nothing was live');
      return null;
    }
    const message =
      'the first start of an engine that delivers the sitemap of site.yaml; purging every mutable response';
    const queued = await refreshWholeSite(live.ref.site_release, [], message);
    db.setMeta(SITEMAP_REFRESH_KEY, queued.operationId);
    return queued;
  }

  async function reconcileWithStore(): Promise<PublishResult | null> {
    const live = await readLiveRef();
    if (!live) return null;
    const explained = new Set<SiteReleaseId>();
    for (const row of db.allOperations()) {
      if (!COMMITTED_STATES.has(row.state)) continue;
      const intent = parseIntentFacts(row.intent);
      if (intent.target?.site_release) explained.add(intent.target.site_release);
      // An older purge of pages alone does not explain the indexes and cached 404s of those releases.
      const { reconciled_through: through, invalidation } = intent;
      if (!through) continue;
      const rows = db.invalidationsFor(row.operation_id);
      if (refreshStands({ state: row.state, invalidation }, rows)) explained.add(through);
    }
    const unexplained: SiteReleaseId[] = [];
    for (let id: SiteReleaseId | null = live.ref.site_release; id && !explained.has(id);) {
      unexplained.push(id);
      id = (await readRecord('site-release', siteReleaseKey(id))).parent;
    }
    if (unexplained.length === 0) return null;
    const through = live.ref.site_release;
    return refreshWholeSite(
      through,
      unexplained,
      `${unexplained.length} committed site release(s) up to ${through} have no invalidation state in this database; purging all HTML and every other mutable response (indexes, 404s)`,
    );
  }

  return { reconcileWithStore, refreshForSitemaps, pendingByCache: () => pendingByCache(db) };
}

export type RecoverSteps = Pick<PublisherSteps, 'terminal' | 'guarded'> &
  Pick<ReturnType<typeof reconciliation>, 'reconcileWithStore'> & {
    resolveUnknown: (intent: PublishIntent) => Promise<PublishResult>;
    runInvalidations: () => Promise<InvalidationRun>;
  };

/** `operation recover`: open intents resolved, the store reconciled, due invalidations run. */
export function recoverOp({ db, ts }: PublisherCore, steps: RecoverSteps) {
  const { terminal, guarded, resolveUnknown, reconcileWithStore, runInvalidations } = steps;

  /** `liveWrites`: the open writes of live the caller confirmed; another one refuses it all, before any change. */
  async function recover({ liveWrites, onConfirmed }: RecoverOptions = {}): Promise<RecoverResult> {
    refuseUnconfirmed(db, liveWrites);
    await onConfirmed?.();
    const operations: PublishResult[] = [];
    // Intents that stopped before their CAS was sent are marked failed (live unchanged, uploads are
    // harmless orphans); the author re-runs the request (§6.5 "MAY be marked failed").
    for (const intent of db.intentsInStates(['requested', 'prepared', 'rebasing'])) {
      operations.push(
        terminal(
          intent,
          'failed',
          'PUBLISH_INTERRUPTED',
          `Interrupted in state ${intent.state} before the CAS; live is unchanged. Re-run the request.`,
        ),
      );
    }
    for (const intent of db.intentsInStates(['commit_pending', 'commit_unknown'])) {
      if (intent.state === 'commit_pending')
        db.saveIntent(intent, ts(), 'commit_unknown', 'recovered: CAS outcome unknown');
      operations.push(await guarded(intent, () => resolveUnknown(intent)));
    }
    // §11 reconciliation, after open intents are resolved: every committed site release newer than
    // the newest one SQLite can explain must have durable invalidation state here. If not (fresh DB,
    // restored older backup, another publisher's commit), enqueue one purge-all with both phases.
    try {
      const reconciliation = await reconcileWithStore();
      if (reconciliation) operations.push(reconciliation);
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      // Store unreadable: retried on the next recover(); nothing is assumed.
    }
    const invalidations = await runInvalidations();
    return { operations, invalidations };
  }

  return { recover };
}

export type StatusSteps = Pick<PublisherSteps, 'loadLive' | 'readRef'> &
  Pick<ReturnType<typeof reconciliation>, 'pendingByCache'> & {
    activePurger: Purger | null;
    activeTarget: string | null;
    liveOrigin: string | null;
  };

/** An open write of live that brings other redirects: recovery may bring them live, so whoever confirms it is told. */
const bringsRedirects = (intent: IntentFacts, state: OperationRow['state']): boolean =>
  (state === 'commit_pending' || state === 'commit_unknown') &&
  intent.channel !== 'preview' &&
  intent.changes_redirects === true;

/** One operation as `status` lists it. */
function statusOperation(row: OperationRow): PublisherStatus['operations'][number] {
  const intent = parseIntentFacts(row.intent);
  // The target itself when committed (so `committed.x` is `intent.target.x`).
  const committed = COMMITTED_STATES.has(row.state) && intent.target;
  return {
    operation_id: row.operation_id,
    kind: row.kind,
    state: row.state,
    pages: intent.pages ?? [],
    created_at: row.created_at,
    message: row.message,
    site_release: committed ? committed.site_release : null,
    generation: committed ? committed.generation : null,
    rollback_to: intent.rollback_to ?? null,
    code_release: intent.code_release ?? (committed ? committed.code_release : null),
    source_revision: intent.source_revision ?? null,
    source_repository: intent.source_repository ?? null,
    block_warnings: toldWarnings(intent, row.state),
    preview_mode: intent.preview_mode ?? null,
    ...(bringsRedirects(intent, row.state) ? { redirects: true as const } : {}),
    ...(row.details_removed_at === null ? {} : { details_removed_at: row.details_removed_at }),
  };
}

function sitemapStatus({ sitemap_files: files }: SiteReleaseRecord, liveOrigin: string | null) {
  if (!files) return null;
  const isMoved = files.manifest !== undefined && files.origin !== liveOrigin;
  return {
    target: files.target,
    urls: files.urls,
    none: isMoved ? ('address-changed' as const) : (files.none ?? null),
  };
}

/** `status`: live, preview, the operations asked for (every one by default) and the pending invalidations. */
export function statusOp({ db, readRecord }: PublisherCore, steps: StatusSteps) {
  const { loadLive, readRef, pendingByCache, activePurger, activeTarget } = steps;

  // Every operation, or only the newest migration (its body is the only one parsed).
  function listedRows(which: NonNullable<StatusOptions['operations']>): OperationRow[] {
    if (which === 'all') return db.allOperations();
    const newest = db.newestMigrationOperation();
    return newest ? [newest] : [];
  }

  async function status(options: StatusOptions = {}): Promise<PublisherStatus> {
    let live: PublisherStatus['live'] = null;
    const loaded = await loadLive();
    if (loaded) {
      live = {
        generation: loaded.ref.generation,
        site_release: loaded.srId,
        content_release: loaded.sr.content_release,
        code_release: loaded.sr.code_release,
        operation: loaded.ref.operation,
        committed_at: loaded.ref.committed_at,
        source_revision: loaded.sr.source_revision ?? null,
        source_repository: loaded.sr.source_repository ?? null,
        parent: loaded.sr.parent,
        operation_kind: loaded.sr.operation.kind,
        sitemap: sitemapStatus(loaded.sr, steps.liveOrigin),
      };
    }
    let previewState: PublisherStatus['preview'] = null;
    const previewRef = await readRef('preview');
    if (previewRef) {
      const sr = await readRecord('site-release', siteReleaseKey(previewRef.ref.site_release, PREVIEW_PREFIX));
      previewState = {
        generation: previewRef.ref.generation,
        site_release: previewRef.ref.site_release,
        content_release: sr.content_release,
        code_release: sr.code_release,
        committed_at: previewRef.ref.committed_at,
      };
    }
    const operations = listedRows(options.operations ?? 'all').map(statusOperation);
    return {
      live,
      preview: previewState,
      operations,
      pendingInvalidations: db.pendingInvalidations().length,
      pendingByCache: pendingByCache(),
      cache: { configured: activePurger !== null, target: activeTarget },
    };
  }

  return { status };
}
