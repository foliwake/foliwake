// Reserved cache health route (multi-site mode, `/__cache-probe` on a live
// host): 404 no-store when this site's pointer and its site release are
// readable, 503 when the store cannot answer. Never depends on page paths.
import type { IncomingMessage, ServerResponse } from 'node:http';

import { propertyOf } from '@foliwake/versioned-repository/foliwake-records';
import { Unavailable } from './errors.js';
import type { HandlerState } from './handler-state.js';
import { RELEASE_ID_PATTERN, readChannelRef, readSiteRelease } from './release-reads.js';
import { NO_STORE_TEXT_HEADERS, UNAVAILABLE_HEADERS, send } from './responses.js';

export async function probe(state: HandlerState, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const exchange = { req, res, method: req.method === 'HEAD' ? 'HEAD' : 'GET' };
  try {
    const siteRef = await readChannelRef(state);
    if (siteRef) {
      if (!RELEASE_ID_PATTERN.test(siteRef.site_release ?? '')) {
        throw new Unavailable(`invalid site release id in ${state.layout.ref}`);
      }
      await readSiteRelease(state, siteRef.site_release);
    }
    return send(state, exchange, 404, NO_STORE_TEXT_HEADERS, 'Cache probe: store reachable\n');
  } catch (error) {
    state.log(`[origin] cache probe failed: ${propertyOf(error, 'message')}`);
    return send(state, exchange, 503, UNAVAILABLE_HEADERS, 'Cache probe: store unavailable\n');
  }
}
