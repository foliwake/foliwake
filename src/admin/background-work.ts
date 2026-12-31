// The work of the admin server that no request asks for.
import { cachePurger, needsRefreshRunner } from '../cdn/purger.js';
import { assertCredentials, type Site } from '../sites/config.js';
import { createSiteContext } from '../sites/context.js';
import { startCheckoutCleaning } from './checkout-cleaning.js';
import { lookByConfig, startDetailCleaning } from './detail-cleaning.js';
import type { OperationDetails } from './operation-details.js';
import { type RefreshRetrySite, startRefreshRetry } from './refresh-retry.js';
import { pendingRefreshes } from './release-delivery.js';
import { sitemapRefreshOf } from './sitemap-refresh.js';

function refreshRetrySiteOf(configFile: string, site: Site): RefreshRetrySite {
  async function runQueue(timeoutMs: number) {
    assertCredentials({ file: configFile }, site);
    const ctx = await createSiteContext(site, { purger: await cachePurger(site), ensure: false });
    try {
      const publisher = await ctx.openPublisher({ requireBinding: true });
      await publisher.refreshForSitemaps();
      return await publisher.runInvalidations({ wait: true, timeoutMs });
    } finally {
      ctx.close();
    }
  }
  async function pending() {
    const queued = await pendingRefreshes(site.dbPath);
    const isDue = (await sitemapRefreshOf(site)) === 'due';
    return isDue ? { ...queued, count: queued.count + 1 } : queued;
  }
  return { id: site.id, pending, runQueue };
}

/** The sites whose queue the server keeps running; any other only until its refresh for the sitemap is acknowledged. */
export async function sitesToRefresh(configFile: string, sites: readonly Site[]): Promise<RefreshRetrySite[]> {
  const chosen: Site[] = [];
  for (const site of sites) {
    if (needsRefreshRunner(site) || (await sitemapRefreshOf(site)) !== 'done') chosen.push(site);
  }
  return chosen.map((site) => refreshRetrySiteOf(configFile, site));
}

export interface BackgroundOptions {
  configFile: string;
  dataDir: string | null;
  sites: () => Promise<Site[]>;
  /** The removals that the owner asked for in the dashboard: they end with the others. */
  details: Pick<OperationDetails, 'stop'>;
}

/** What runs beside the requests for as long as the server does: cache refreshes, checkouts, old operations. */
export function startBackgroundWork({ configFile, dataDir, sites, details: decisions }: BackgroundOptions) {
  const refreshRetry = startRefreshRetry({
    sites: async () => sitesToRefresh(configFile, await sites()),
  });
  const checkouts = startCheckoutCleaning({ dataDir, sites });
  const details = startDetailCleaning({ sites, look: lookByConfig(configFile) });
  const stopCleaning = async (): Promise<void> => {
    await Promise.all([checkouts.stop(), details.stop(), decisions.stop()]);
  };
  return {
    /** First of all when the server ends: a request may be waiting for what is being cleaned. */
    stopCleaning,
    stop: async (): Promise<void> => void (await Promise.all([refreshRetry.stop(), stopCleaning()])),
  };
}
