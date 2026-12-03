// Purges a Worker's edge cache by tag (origin/response-cache.ts) through the Cloudflare API. Works
// with the publisher's durable refresh queue: a failure throws, so the row stays pending and is
// retried, by whichever process runs the queue, for as long as it takes. One purge per publication is
// enough: an entry a slow request stored later is removed by that request, or expires (FRESH_MS).
//
// A purge is one request, so a retry has no progress to lose or to keep: the row stays pending until
// that request is acknowledged, whatever the plan allows.
//
// Requests are rate limited here to the plan's documented limit, so that a large publication waits its
// turn in the queue and is not refused:
// https://developers.cloudflare.com/cache/how-to/purge-cache/
import { mutableTag, pathTag } from '@foliwake/origin/response-cache';
import type { PurgeRequest, Purger } from '../publish/index.js';
import type { CloudflarePlan } from '../shared/config.js';

// Cloudflare accepts at most 100 tags in one request. Above this, one purge of the site's mutable tag
// does the work. It evicts more than was asked, which costs little: those entries expire within
// FRESH_MS anyway.
const MAX_PATH_TAGS = 100;
// How long one purge waits for its turn. Longer than this, the row goes back to the queue.
const MAX_WAIT_FOR_TURN_MS = 10000;

// Purge by tag: a token bucket per account.
const TAG_PURGE_LIMITS: Readonly<Record<CloudflarePlan, { requestsPerSecond: number; burst: number }>> = {
  free: { requestsPerSecond: 5 / 60, burst: 25 },
  pro: { requestsPerSecond: 5, burst: 25 },
  business: { requestsPerSecond: 10, burst: 50 },
  enterprise: { requestsPerSecond: 50, burst: 500 },
};

/** Asks the publisher to try this row again no sooner than this. */
export class PurgeRetryLater extends Error {
  constructor(message: string, readonly retryAfterMs: number) {
    super(message);
  }
}

interface TokenBucket {
  tokens: number;
  updatedAt: number;
}

// Sites of one process that share a token share its limit. Other processes are not counted here:
// their requests can bring a 429, which goes back to the queue like any failure.
const bucketsByToken = new Map<string, TokenBucket>();

/** Milliseconds until a request may go; a request that may go now takes its token. */
function takeTurn(bucket: TokenBucket, plan: CloudflarePlan, now: number): number {
  const { requestsPerSecond, burst } = TAG_PURGE_LIMITS[plan];
  const elapsedSeconds = (now - bucket.updatedAt) / 1000;
  bucket.tokens = Math.min(burst, bucket.tokens + elapsedSeconds * requestsPerSecond);
  bucket.updatedAt = now;
  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    return 0;
  }
  return Math.ceil(((1 - bucket.tokens) / requestsPerSecond) * 1000);
}

/** A Retry-After header in milliseconds: seconds or a date. Null when absent or not understood. */
function retryAfterMsOf(header: string | null, now: number): number | null {
  if (header === null) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

function tagsOf({ site, urls, allHtml, allMutable }: PurgeRequest): string[] {
  const pathTags = [...new Set(urls.map((url) => pathTag(site, url)))];
  const purgesEverything = allHtml || allMutable === true || pathTags.length > MAX_PATH_TAGS;
  return purgesEverything ? [mutableTag(site)] : pathTags;
}

export interface CloudflarePurgerOptions {
  zoneId: string;
  token: string;
  /** Default: the lowest limit, which is safe on any plan. */
  plan?: CloudflarePlan;
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const sleepFor = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function createCloudflarePurger({
  zoneId,
  token,
  plan = 'free',
  fetch: fetchImpl = fetch,
  timeoutMs = 10000,
  now = Date.now,
  sleep = sleepFor,
}: CloudflarePurgerOptions): Purger {
  function bucketOfToken(): TokenBucket {
    let bucket = bucketsByToken.get(token);
    if (!bucket) {
      bucket = { tokens: TAG_PURGE_LIMITS[plan].burst, updatedAt: now() };
      bucketsByToken.set(token, bucket);
    }
    return bucket;
  }

  async function waitForTurn(): Promise<void> {
    const bucket = bucketOfToken();
    const waitMs = takeTurn(bucket, plan, now());
    if (waitMs === 0) return;
    if (waitMs > MAX_WAIT_FOR_TURN_MS) {
      throw new PurgeRetryLater(`Cloudflare purge waits its turn: the ${plan} plan's rate limit allows another request in ${Math.ceil(waitMs / 1000)} s`, waitMs);
    }
    await sleep(waitMs);
    await waitForTurn();
  }

  async function purgeTags(tags: string[]): Promise<void> {
    await waitForTurn();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zoneId)}/purge_cache`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ tags }),
        signal: controller.signal,
      });
      const body = (await res.json().catch(() => null)) as { success?: boolean; errors?: Array<{ code?: number; message?: string }> } | null;
      if (!res.ok || body?.success !== true) {
        const detail = (body?.errors ?? []).map((error) => `${error.code ?? ''} ${error.message ?? ''}`.trim()).join('; ');
        const message = `Cloudflare purge failed: HTTP ${res.status}${detail ? ` (${detail})` : ''}`;
        const retryAfterMs = retryAfterMsOf(res.headers.get('retry-after'), now());
        throw retryAfterMs === null ? new Error(message) : new PurgeRetryLater(message, retryAfterMs);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    kind: 'cloudflare',
    target: `cloudflare zone ${zoneId}`,
    singlePurge: true,
    async purge(request: PurgeRequest): Promise<void> {
      const tags = tagsOf(request);
      if (tags.length > 0) await purgeTags(tags);
    },
  };
}
