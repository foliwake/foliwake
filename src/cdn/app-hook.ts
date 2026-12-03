// An app subscriber of a site's deliveries (contract §8.7): the app that embeds the site and caches its
// pages (`@foliwake/next`) is told, by a signed POST, that the caches in front of the origin now serve a
// generation. It is a member of the site's purger set with refresh rows of its own, so a failed hook is
// retried durably like a purge. The row runs only after the caches' final purges (`after: 'caches'`).
import { createHmac, randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

import type { HookRelease, PurgeRequest, Purger } from '../publish/purge-types.js';
import { type AddressLookup, type CheckedAddress, checkedHookAddresses } from '../shared/hook-address.js';
import { type CacheProbe, checkThroughCache, samplePaths } from './cache-sample.js';

/** Above this many paths a hook says `all` (the Worker purge's MAX_PATH_TAGS, src/cdn/cloudflare.ts). */
export const HOOK_PAGES_LIMIT = 100;
const POST_TIMEOUT_MS = 10_000;

export interface AppNotifierOptions {
  id: string;
  url: string;
  /** The signing secret, resolved when a hook is sent (CredentialProvider); null: not set. */
  secret: () => Promise<string | null>;
  /** The variable the secret is stored under, for messages only. */
  secretName: string;
  /** Reads back through the site's Varnish; null when there is none (`verified: false`). */
  probe?: CacheProbe | null;
  allowPrivate?: boolean;
  /** Tests only: replaces the connection pinned to the checked addresses. */
  fetch?: typeof globalThis.fetch;
  lookup?: AddressLookup;
  now?: () => Date;
  timeoutMs?: number;
}

export interface AppNotifier extends Purger {
  readonly kind: 'app';
  readonly target: string;
  /** `ping`: whether the app answers a signed hook (nothing is revalidated). */
  ping(site: string): Promise<void>;
}

/** The body of a delivery: `pages` only when there are at most HOOK_PAGES_LIMIT of them. */
export function deliveryBody(request: PurgeRequest, release: HookRelease, verified: boolean, sentAt: string) {
  const all = request.allHtml || request.allMutable === true || request.urls.length > HOOK_PAGES_LIMIT;
  return {
    version: 1,
    event: 'delivery.settled',
    site: request.site,
    generation: release.generation,
    release: release.siteRelease,
    codeRelease: release.codeRelease,
    operation: release.operation,
    ...(all ? {} : { pages: [...request.urls] }),
    all,
    verified,
    sentAt,
  };
}

/** `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`. */
export function signatureOf(secret: string, body: string, at: Date): string {
  const t = Math.floor(at.getTime() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

interface HookPost {
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}

/**
 * A lookup that answers the checked addresses whatever the name resolves to now (no DNS rebinding). All of
 * them, so a dual-stack name (localhost: ::1 and 127.0.0.1) still connects to the one that listens.
 */
function pinnedTo(targets: CheckedAddress[]): net.LookupFunction {
  const [first] = targets as [CheckedAddress];
  return (_name, options, callback) => {
    if (options.all) callback(null, targets);
    else callback(null, first.address, first.family);
  };
}

/**
 * POSTs over a connection to one of `targets` and answers the status. The reply body is never read: the app's
 * words would reach the row's error, which the site's organisation reads. Redirects are never followed.
 */
function postPinned(endpoint: URL, targets: CheckedAddress[], post: HookPost): Promise<number> {
  const transport = endpoint.protocol === 'https:' ? https : http;
  const host = endpoint.hostname.replace(/^\[|\]$/g, '');
  const options = {
    method: 'POST',
    path: `${endpoint.pathname}${endpoint.search}`,
    headers: { ...post.headers, 'Content-Length': String(Buffer.byteLength(post.body)) },
    signal: post.signal,
    lookup: pinnedTo(targets),
    ...(net.isIP(host) ? {} : { servername: host }),
  };
  return new Promise((resolve, reject) => {
    const request = transport.request(endpoint, options, (response) => {
      response.destroy();
      resolve(response.statusCode ?? 0);
    });
    request.on('error', (error: NodeJS.ErrnoException) => reject(unreachable(error)));
    request.end(post.body);
  });
}

function unreachable(error: NodeJS.ErrnoException): Error {
  const code = error.name === 'AbortError' ? 'timeout' : (error.code ?? 'connection error');
  return new Error(`the app hook could not be delivered (${code})`);
}

function refusal(status: number, hookName: string, secretName: string): string {
  if (status === 401 || status === 403)
    return `the app ${hookName} refused the signature (${status}): secret mismatch, check ${secretName}`;
  if (status === 410) return `the app ${hookName} answered 410 Gone: remove its "app" provider from the site`;
  if (status >= 300 && status < 400)
    return `the app ${hookName} answered a redirect (${status}); hooks never follow one`;
  return `the app ${hookName} answered ${status}`;
}

export function createAppNotifier(options: AppNotifierOptions): AppNotifier {
  const { id, url, secret, secretName, probe = null, allowPrivate = false } = options;
  const fetchImpl = options.fetch;
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? POST_TIMEOUT_MS;
  const target = `app ${id}`;

  async function signingSecret(): Promise<string> {
    const value = await secret();
    if (!value) throw new Error(`the app hook secret is not set: run \`foliwake credential set ${secretName}\``);
    return value;
  }

  async function send(endpoint: URL, targets: CheckedAddress[], post: HookPost): Promise<number> {
    if (!fetchImpl) return postPinned(endpoint, targets, post);
    const response = await fetchImpl(endpoint, { method: 'POST', redirect: 'manual', ...post });
    await response.body?.cancel();
    return response.status;
  }

  async function post(event: string, body: string): Promise<void> {
    const key = await signingSecret();
    const endpoint = new URL(url);
    const targets = await checkedHookAddresses(endpoint, allowPrivate, options.lookup);
    const headers = {
      'Content-Type': 'application/json',
      'Foliwake-Event': event,
      'Foliwake-Delivery': randomUUID(),
      'Foliwake-Signature': signatureOf(key, body, now()),
    };
    const post = { headers, body, signal: AbortSignal.timeout(timeoutMs) };
    const status = await send(endpoint, targets, post);
    if (status >= 200 && status < 300) return;
    throw new Error(refusal(status, id, secretName));
  }

  async function verify(request: PurgeRequest, release: HookRelease): Promise<boolean> {
    if (probe === null) return false;
    const all = request.allHtml || request.allMutable === true;
    const paths = samplePaths(request.urls, all, release.livePage);
    if (paths.length === 0 || release.generation === 0) return false;
    await checkThroughCache(probe, paths, release, request.allHtml);
    return true;
  }

  return {
    kind: 'app',
    target,
    singlePurge: true,
    after: 'caches',
    async purge(request) {
      const release = request.release;
      if (!release) throw new Error(`the ${target} hook needs the release it announces`);
      const verified = await verify(request, release);
      const body = JSON.stringify(deliveryBody(request, release, verified, now().toISOString()));
      await post('delivery.settled', body);
    },
    async ping(site) {
      await post('ping', JSON.stringify({ version: 1, event: 'ping', site, sentAt: now().toISOString() }));
    },
  };
}
