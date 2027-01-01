// The delivery Worker: the Foliwake origin, running on Cloudflare. Requests come here; pages come from
// the edge cache or, on a miss, through the read broker (broker.js).
import { httpServerHandler } from 'cloudflare:node';
import { env, waitUntil } from 'cloudflare:workers';
import { assetPathOf } from '@foliwake/origin/asset-urls';
import { BROKER_CONTRACT, STREAM_LENGTH_HEADER, WORKER_READ_LIMITS, createOrigin } from '@foliwake/origin/server';
import { createServiceTokenVerifier, parseServiceTokenKeys } from '@foliwake/origin/service-token';
import { compileGlob, globMatches } from '@foliwake/release-formats/query';
import { assetFromCache } from './asset-response.js';
import { createBrokerAssetStreams, createBrokerStore } from './broker-store.js';
import { createEdgeCache } from './edge-cache.js';
import { deliveryReadLimits } from './read-limits-config.js';

const INTERNAL_PORT = 8080; // not a network port: how the runtime hands requests to the Node origin

const edgeCache = createEdgeCache(env.CACHE_HOST, waitUntil);
const store = createBrokerStore(env.READ_BROKER, WORKER_READ_LIMITS.maxObjectBytes);
const assetStreams = createBrokerAssetStreams(env.READ_BROKER);
// Read as the module loads, so that a bad value fails the deploy rather than a request.
const readLimits = deliveryReadLimits(env.MAX_ASSET_BYTES);

// Emergency restrictions live in the Worker's settings, outside any release, so no rollback undoes them.
const emergencyDeny = JSON.parse(env.EMERGENCY_DENY ?? '[]').map(compileGlob);
const isEmergencyDenied = (pathname) => emergencyDeny.some((glob) => globMatches(glob, pathname));
// A JWK Set, so that a rotation can list two keys; one JWK is still read. Parsed here so a bad value fails the deploy.
const tokenKeys = parseServiceTokenKeys(env.TOKEN_PUBLIC_JWK);

// Started on the first request: the runtime refuses random bytes while a module loads.
let originStarted = false;
function startOriginOnce() {
  if (originStarted) return;
  originStarted = true;
  const verifyToken = createServiceTokenVerifier({ issuer: env.TOKEN_ISSUER, keys: tokenKeys });
  const origin = createOrigin({
    store,
    site: env.SITE,
    channel: 'live',
    access: {
      verifyToken,
      emergencyDeny,
      redirectReady: () => env.READ_BROKER.redirectReady(BROKER_CONTRACT, env.SITE, env.EMERGENCY_DENY ?? '[]', 'max'),
      redirect: (release, path, token) => env.READ_BROKER.redirect(BROKER_CONTRACT, release, path, token),
    },
    responseCache: edgeCache,
    assetStreams,
    streamLengthHeader: true,
    readLimits,
    liveUrl: env.LIVE_URL || null,
    log: (text) => console.error(text),
  });
  origin.listen(INTERNAL_PORT);
}

const originHandler = httpServerHandler({ port: INTERNAL_PORT });

// The Node layer drops Content-Length from a streamed body. A fixed-length stream restores it, and
// fails the response if the store sends a different number of bytes.
function withStreamLength(response) {
  const length = response.headers.get(STREAM_LENGTH_HEADER);
  if (length === null || response.body === null) return response;
  const headers = new Headers(response.headers);
  headers.delete(STREAM_LENGTH_HEADER);
  const { readable, writable } = new FixedLengthStream(Number(length));
  response.body.pipeTo(writable).catch((error) => console.error('stream failed', error));
  return new Response(readable, { status: response.status, headers });
}

export default {
  async fetch(request, workerEnv, ctx) {
    startOriginOnce();
    // The default form of an asset URL under an asset prefix, as the origin sees it.
    const pathname = assetPathOf(new URL(request.url).pathname);

    const cacheOptions = { site: env.SITE, edgeCache, isEmergencyDenied, maxAssetBytes: readLimits.maxAssetBytes };
    const cachedAsset = await assetFromCache(request, pathname, cacheOptions);
    if (cachedAsset) return cachedAsset;
    return withStreamLength(await originHandler.fetch(request, workerEnv, ctx));
  },
};
