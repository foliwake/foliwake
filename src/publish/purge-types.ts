// The CDN invalidation adapter's types (moved unchanged out of publish/index.ts, which re-exports them).
import type { InvalidationPhase } from './db.js';

/**
 * One cache purge (contract §8.4): selected URL paths, all HTML of `site`, or
 * both; a purger must execute every scope given (all HTML does not cover
 * non-HTML responses at the paths) and throw unless all of them succeeded.
 */
export interface PurgeRequest {
  site: string;
  urls: string[];
  allHtml: boolean;
  phase: InvalidationPhase;
  /**
   * Query index: every non-immutable response of
   * `site` (HTML, index JSON, sitemap, negative 404s), queued by recovery without
   * a database. A purger that cannot execute it must throw (the row is retried).
   */
  allMutable?: boolean;
  /**
   * What went live, given to app subscribers only (contract §8.7, `kind: 'app'`): the generation the
   * notified app may rely on, and the operation(s) behind it. Caches never receive it.
   */
  release?: HookRelease;
}

/** The live state an app hook announces (contract §8.7). */
export interface HookRelease {
  /** The live generation the caches were refreshed for; 0 when not known (`engine_update`). */
  generation: number;
  siteRelease: string | null;
  codeRelease: string | null;
  operation: { id: string; kind: string };
  /** One live page path: the HTML sample the cache check reads when no page path is in `urls`. */
  livePage?: string | null;
}

/**
 * The CDN invalidation adapter (a throw schedules a retry with backoff). An error with a `retryAfterMs`
 * number asks for no retry sooner than that.
 */
export interface Purger {
  readonly kind?: string;
  /**
   * The cache this purger evicts from, as recorded with each refresh row and
   * purge audit entry (never a credential), e.g. `varnish http://127.0.0.1:8090`.
   * Default: `kind`, else `custom`.
   */
  readonly target?: string;
  /** One purge per commit, with no settle delay: the cache bounds a late write itself (cdn/cloudflare.ts). */
  readonly singlePurge?: boolean;
  /**
   * A site with several caches (cdn/purger.ts createPurgerSet): the caches themselves. Each gets refresh
   * rows of its own, and `purge` of the set is never called.
   */
  readonly members?: readonly Purger[];
  /**
   * `caches`: this purger is an app subscriber (contract §8.7). Its row of an operation runs only once
   * no other final refresh of that operation is pending, so the app reads what the caches now serve.
   */
  readonly after?: 'caches';
  purge(request: PurgeRequest): Promise<unknown>;
}

/** The refreshes one cache is still owed. `target` null: rows recorded before targets existed. */
export interface PendingForCache {
  target: string | null;
  pending: number;
  attempts: number;
  lastError: string | null;
}
