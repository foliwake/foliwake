// What a response cache keeps of a response. Separate from cached-responses.ts, which answers from
// the cache and therefore needs send(); send() needs only this.
import type { OutgoingHttpHeaders, ServerResponse } from 'node:http';

import type { SiteRefRecord } from '@foliwake/versioned-repository/foliwake-records';
import type { HandlerState } from './handler-state.js';
import { readChannelRef } from './release-reads.js';

async function refIsStillCurrent(state: HandlerState, siteRef: SiteRefRecord): Promise<boolean> {
  const current = await readChannelRef(state);
  return current?.site_release === siteRef.site_release && current.generation === siteRef.generation;
}

/** The response goes by this release: the cache keeps it only while the release is still current. */
export function pinCacheTarget(state: HandlerState, res: ServerResponse, siteRef: SiteRefRecord): void {
  const target = state.cacheTargets.get(res);
  if (target) target.siteRef = siteRef;
}

// Stores what a cache may keep: a finished 200 or a public 404, as the origin produced it.
export function rememberResponse(
  state: HandlerState,
  res: ServerResponse,
  status: number,
  headers: OutgoingHttpHeaders,
  body: string | Buffer | undefined,
): void {
  const { responseCache } = state;
  const target = state.cacheTargets.get(res);
  if (!target || !responseCache || (status !== 200 && status !== 404)) return;
  const cacheControl = headers['Cache-Control'];
  const isPublic = typeof cacheControl === 'string' && cacheControl.startsWith('public');
  if (!isPublic || body === undefined) return;
  const { siteRef } = target;
  const entry = {
    status,
    headers,
    body: Buffer.isBuffer(body) ? body : Buffer.from(body),
    freshUntil: target.freshUntil,
    closed: state.closedResponses.has(res),
    tags: target.tags,
    ...(target.retryWithToken ? { retryWithToken: true } : {}),
  };
  responseCache.put(target.key, entry, siteRef && (() => refIsStillCurrent(state, siteRef)));
}
