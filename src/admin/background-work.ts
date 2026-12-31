// The work of the admin server that no request asks for.
import { cachePurger, needsRefreshRunner } from '../cdn/purger.js';
import { assertCredentials, type Site } from '../sites/config.js';
import { createSiteContext } from '../sites/context.js';
import { startCheckoutCleaning } from './checkout-cleaning.js';
import { lookByConfig, startDetailCleaning } from './detail-cleaning.js';
import { type RefreshRetrySite, startRefreshRetry } from './refresh-retry.js';
import { pendingRefreshes } from './release-delivery.js';

function refreshRetrySiteOf(configFile: string, site: Site): RefreshRetrySite {
  async function runQueue(timeoutMs: number) {
    assertCredentials({ file: configFile }, site);
    const ctx = await createSiteContext(site, { purger: await cachePurger(site), ensure: false });
    try {
      const publisher = await ctx.openPublisher({ requireBinding: true });
      return await publisher.runInvalidations({ wait: true, timeoutMs });
    } finally {
      ctx.close();
    }
  }
  return { id: site.id, pending: () => pendingRefreshes(site.dbPath), runQueue };
}

/** What runs beside the requests for as long as the server does: cache refreshes, checkouts, old operations. */
export function startBackgroundWork(configFile: string, dataDir: string | null, sites: () => Promise<Site[]>) {
  const refreshRetry = startRefreshRetry({
    sites: async () => (await sites()).filter(needsRefreshRunner).map((site) => refreshRetrySiteOf(configFile, site)),
  });
  const checkouts = startCheckoutCleaning({ dataDir, sites });
  const details = startDetailCleaning({ sites, look: lookByConfig(configFile) });
  const stopCleaning = async (): Promise<void> => void (await Promise.all([checkouts.stop(), details.stop()]));
  return {
    /** First of all when the server ends: a request may be waiting for what is being cleaned. */
    stopCleaning,
    stop: async (): Promise<void> => void (await Promise.all([refreshRetry.stop(), stopCleaning()])),
  };
}
