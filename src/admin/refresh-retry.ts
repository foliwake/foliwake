// Runs the durable cache refresh queue of the sites that purge a Worker's cache or notify an app
// (src/cdn/purger.ts needsRefreshRunner), for as long as the admin runs. A purge or hook that failed is
// retried here without anyone asking, and one still pending after a while is said in the log (`[cache]
// ALERT`); rows older than a day stay pending, never acknowledged unsent. Other sites are touched
// once only (sitemap-refresh.ts): their refreshes are finished by the publication that queued them, or by `operation recover --wait`.
import type { InvalidationRun } from '../publish/index.js';

const RETRY_EVERY_MS = 30_000;
// How long one pass may wait for the state database, which a publication may be holding.
const PASS_TIMEOUT_MS = 1000;
// The longest a page can stay stale in a Worker's cache whatever happens, so past this a refresh that
// has not finished only matters for caches without that bound. Worth saying.
const ALERT_AFTER_MS = 5 * 60 * 1000;
const ALERT_AGAIN_AFTER_MS = 30 * 60 * 1000;

export interface PendingRefreshes {
  count: number;
  /** When the oldest pending refresh was queued, epoch milliseconds. */
  oldestQueuedAt: number | null;
  lastError: string | null;
}

export interface RefreshRetrySite {
  id: string;
  /** What is pending now, read without opening a publisher. */
  pending(): Promise<PendingRefreshes>;
  /** One pass of the queue. */
  runQueue(timeoutMs: number): Promise<Pick<InvalidationRun, 'processed' | 'pending'>>;
}

export interface RefreshRetryOptions {
  /** The sites to look after, asked for on every pass: the configuration can change. */
  sites(): Promise<RefreshRetrySite[]>;
  log?: (text: string) => void;
  intervalMs?: number;
  now?: () => number;
}

export interface RefreshRetry {
  /** One pass, for tests; the timer calls the same. */
  runOnce(): Promise<void>;
  stop(): Promise<void>;
}

export function startRefreshRetry({ sites, log = console.error, intervalMs = RETRY_EVERY_MS, now = Date.now }: RefreshRetryOptions): RefreshRetry {
  const lastAlertAt = new Map<string, number>();
  let running: Promise<void> | null = null;
  let stopped = false;

  function alertIfOverdue(site: RefreshRetrySite, left: PendingRefreshes): void {
    const isOverdue = left.count > 0 && left.oldestQueuedAt !== null && now() - left.oldestQueuedAt > ALERT_AFTER_MS;
    if (!isOverdue) return;
    const alertedAt = lastAlertAt.get(site.id);
    if (alertedAt !== undefined && now() - alertedAt < ALERT_AGAIN_AFTER_MS) return;
    lastAlertAt.set(site.id, now());
    const minutes = Math.round((now() - (left.oldestQueuedAt as number)) / 60000);
    log(`[cache] ALERT site ${site.id}: ${left.count} cache refresh(es) still pending after ${minutes} min; last error: ${left.lastError ?? 'none recorded'}`);
  }

  async function passOver(site: RefreshRetrySite): Promise<void> {
    const pending = await site.pending();
    if (pending.count === 0) {
      lastAlertAt.delete(site.id);
      return;
    }
    await site.runQueue(PASS_TIMEOUT_MS);
    alertIfOverdue(site, await site.pending());
  }

  async function pass(): Promise<void> {
    for (const site of await sites()) {
      try {
        await passOver(site);
      } catch (error) {
        log(`[cache] site ${site.id}: the refresh queue could not run: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  function runOnce(): Promise<void> {
    running ??= pass()
      .catch((error) => log(`[cache] the refresh queue could not run: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        running = null;
      });
    return running;
  }

  const timer = setInterval(() => {
    if (!stopped) void runOnce();
  }, intervalMs);
  timer.unref();

  return {
    runOnce,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}
