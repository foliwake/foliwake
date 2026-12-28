// The largest file that what delivers a site can send, as far as its settings say: a site whose cache is Cloudflare is
// delivered by a Worker, which refuses files over its `MAX_ASSET_BYTES`. The engine cannot read a Worker's
// configuration, so the site states a number other than the default: `maxAssetBytes` beside the provider. Every other
// delivery sends files of any size.
import { WORKER_READ_LIMITS } from '@foliwake/origin/server';

import type { RawSiteConfig } from './config-types.js';
import { providerNamed } from './cache-providers.js';

export interface DeliveryCeiling {
  maxBytes: number;
  /** Whether the site states it; false: the default of a Worker. */
  isStated: boolean;
}

/** The ceiling of a site with this `cache` setting; null: none is known. */
function deliveryCeilingOf(cache: RawSiteConfig['cache']): DeliveryCeiling | null {
  const worker = cache?.provider === 'cloudflare' ? cache : providerNamed(cache?.providers, 'cloudflare');
  if (worker === undefined) return null;
  const { maxAssetBytes } = worker;
  return { maxBytes: maxAssetBytes ?? WORKER_READ_LIMITS.maxAssetBytes, isStated: maxAssetBytes !== undefined };
}

/** The resolved site's `deliveryCeiling`, set only where one is known. */
export function deliveryCeilingSetting(cache: RawSiteConfig['cache']): { deliveryCeiling?: DeliveryCeiling } {
  const deliveryCeiling = deliveryCeilingOf(cache);
  return deliveryCeiling === null ? {} : { deliveryCeiling };
}
