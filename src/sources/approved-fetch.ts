// The approved HTTP access of a plugin operation (OperationContext.fetch).
//
// - http(s) only; no user name or password in a URL;
// - every destination is resolved once and every resolved address must be
//   public (not loopback, private, link-local, CGNAT, multicast, reserved,
//   documentation, NAT64 or IPv4-mapped private ranges) unless the operator
//   allowlisted the host for this source (operator.allowPrivateHosts); the connection is
//   pinned to the checked address (no DNS rebinding between check and use);
// - GET, HEAD and POST (to obtain tokens); request bodies are POST-only and
//   at most 64 KiB; response bodies at most max(maxPageBytes, maxMediaBytes);
// - at most 5 redirects, same host, never https → http, each target checked
//   again (init.redirect 'manual': none, the 3xx is returned); a request that carries credentials (an Authorization, Proxy-
//   Authorization or Cookie header, or a credential value in its URL or
//   body) never follows redirects (the 3xx response is returned);
// - GET/HEAD are retried at most twice on 429/502/503/504 (Retry-After up to
//   2 s); POST is never retried;
// - the operation's deadline, cancellation and request budget apply;
// - nothing about a request (URL query, headers, body, tokens) is logged or
//   put in an error message.
import dnsPromises from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

import { count } from '../observability/timings.js';
import { AcquisitionError } from './acquisition/errors.js';
import { type HostLedger, hostFamily, parseRetryAfter } from './acquisition/ledger.js';
import { carriesCredentials, FetchRefused, redirectModeOf } from './fetch-request-checks.js';
import { type FetchInit, MAX_REPORTED_RETRY_AFTER_MS, type OperationContext, type RateLimitReportResult } from './plugin-api.js';

export type Limits = OperationContext['limits'];

export interface FetchBudget {
  requests: number;
  /**
   * Bytes received by this job through the approved access (op.fetch
   * bodies). Absent: not counted.
   */
  downloaded?: number;
  /** The job's download budget (`limits.maxDownloadBytes`); absent: unlimited. */
  maxDownloadBytes?: number;
  /** Called once when the download budget is exceeded (the job is stopped). */
  onLimit?: (message: string) => void;
}

/**
 * Counts `bytes` against the job's download budget; false when the budget is
 * now exceeded (the caller destroys the transfer).
 */
export function countDownload(budget: FetchBudget, bytes: number): boolean {
  budget.downloaded = (budget.downloaded ?? 0) + bytes;
  if (budget.maxDownloadBytes === undefined) return true;
  if (budget.downloaded <= budget.maxDownloadBytes) return true;
  budget.onLimit?.(`the job received more than its download limit of ${budget.maxDownloadBytes} bytes`);
  return false;
}

export interface NetworkPolicy {
  /** Hosts (names or IP literals) the operator allows for this one source even when they resolve to non-public addresses. */
  allowHosts: readonly string[];
  /** Name resolution (tests); default: the system resolver, every address. */
  resolve?: (host: string) => Promise<Array<{ address: string; family: number }>>;
}

export const MAX_REQUEST_BODY_BYTES = 64 * 1024;
const MAX_REDIRECTS = 5;
const MAX_RETRIES = 2;
const MAX_RETRY_DELAY_MS = 2000;
/** FetchInit.metric: the request kind the timings count as `http.requests.<metric>`. */
const METRIC = /^[a-z][a-z0-9-]{0,31}$/;

function v4ToNumber(address: string): number {
  return address.split('.').reduce((n, part) => n * 256 + Number(part), 0);
}

// IANA IPv4 Special-Purpose Address Registry entries that are not globally
// reachable unicast (plus multicast and the limited broadcast).
const V4_BLOCKED: ReadonlyArray<[string, number]> = [
  ['0.0.0.0', 8], // this network
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // shared address space (CGNAT)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local (cloud metadata)
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation TEST-NET-1
  ['192.31.196.0', 24], // AS112-v4
  ['192.52.193.0', 24], // AMT
  ['192.88.99.0', 24], // deprecated 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['192.175.48.0', 24], // direct delegation AS112
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation TEST-NET-2
  ['203.0.113.0', 24], // documentation TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, incl. 255.255.255.255
];

function publicV4(address: string): boolean {
  const n = v4ToNumber(address);
  return !V4_BLOCKED.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return ((n & mask) >>> 0) === ((v4ToNumber(base) & mask) >>> 0);
  });
}

// The eight 16-bit groups of an IPv6 address (`::` expanded, embedded IPv4 converted).
function v6Groups(address: string): number[] | null {
  let text = address.toLowerCase().split('%')[0];
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    const n = v4ToNumber(v4[1]);
    text = text.slice(0, -v4[1].length) + `${((n >>> 16) & 0xffff).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, tail] = text.split('::');
  const parse = (part: string | undefined): number[] => (part ? part.split(':').map((g) => Number.parseInt(g, 16)) : []);
  const a = parse(head);
  const b = parse(tail);
  const groups = text.includes('::') ? [...a, ...Array<number>(8 - a.length - b.length).fill(0), ...b] : a;
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

// Prefix match of the first `bits` bits of the groups against `prefix` groups.
function v6In(g: readonly number[], prefix: readonly number[], bits: number): boolean {
  for (let i = 0; i < 8 && bits > 0; i += 1, bits -= 16) {
    const take = Math.min(16, bits);
    const mask = take === 16 ? 0xffff : (0xffff << (16 - take)) & 0xffff;
    if (((g[i] ?? 0) & mask) !== ((prefix[i] ?? 0) & mask)) return false;
  }
  return true;
}

// IANA IPv6 Special-Purpose Address Registry entries that are not globally
// reachable unicast, plus deprecated site-local and multicast. Embedded-IPv4
// forms that reach an IPv4 address are checked against the IPv4 rules instead.
const V6_BLOCKED: ReadonlyArray<[number[], number, string]> = [
  [[0, 0, 0, 0, 0, 0, 0, 0], 128, 'unspecified'],
  [[0, 0, 0, 0, 0, 0, 0, 1], 128, 'loopback'],
  [[0x64, 0xff9b, 1], 48, 'local-use NAT64'],
  [[0x100, 0, 0, 0], 64, 'discard-only'],
  [[0x100, 0, 0, 1], 64, 'dummy prefix (RFC 9780)'],
  [[0x2001, 0], 23, 'IETF protocol assignments (incl. Teredo 2001::/32, benchmarking, ORCHID)'],
  [[0x2001, 0x0db8], 32, 'documentation'],
  [[0x3fff], 20, 'documentation'],
  [[0x5f00], 16, 'segment routing SIDs'],
  [[0xfc00], 7, 'unique local'],
  [[0xfe80], 10, 'link-local'],
  [[0xfec0], 10, 'site-local (deprecated)'],
  [[0xff00], 8, 'multicast'],
];

/** Well-known cloud metadata/agent endpoints outside 169.254.0.0/16 (always refused). */
const METADATA_V4 = ['168.63.129.16' /* Azure WireServer */, '100.100.100.200' /* Alibaba Cloud */, '192.0.0.192' /* Oracle Cloud (legacy) */];
const isLinkLocalOrMetadataV4 = (v4: string): boolean => v4ToNumber(v4) >>> 16 === ((169 << 8) | 254) || METADATA_V4.includes(v4);

/**
 * Link-local and cloud metadata addresses: refused for every source, even a
 * host the operator allowlisted (an allowlisted name must never reach them).
 * Covers 169.254.0.0/16 and well-known metadata endpoints (Azure WireServer,
 * Alibaba, Oracle), fe80::/10, AWS's fd00:ec2::254, and every IPv6 form that
 * embeds such an IPv4 address (mapped, translated, compatible, NAT64 incl.
 * local-use, 6to4, Teredo).
 */
export function isAlwaysBlocked(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return isLinkLocalOrMetadataV4(address);
  if (family !== 6) return false;
  const g = v6Groups(address);
  if (!g) return false;
  if (v6In(g, [0xfe80], 10)) return true; // link-local
  if (v6In(g, [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x254], 128)) return true; // AWS IMDS over IPv6
  const v4At = (hi: number, lo: number): string => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  const last32 = v4At(g[6], g[7]);
  if (v6In(g, [0, 0, 0, 0, 0, 0xffff], 96) || v6In(g, [0, 0, 0, 0, 0xffff, 0], 96) || v6In(g, [0, 0, 0, 0, 0, 0], 96) || v6In(g, [0x64, 0xff9b, 0, 0, 0, 0], 96) || v6In(g, [0x64, 0xff9b, 1], 48)) {
    if (isLinkLocalOrMetadataV4(last32)) return true;
  }
  if (v6In(g, [0x2002], 16) && isLinkLocalOrMetadataV4(v4At(g[1], g[2]))) return true; // 6to4
  if (v6In(g, [0x2001, 0], 32) && isLinkLocalOrMetadataV4(v4At(g[6] ^ 0xffff, g[7] ^ 0xffff))) return true; // Teredo client (obfuscated)
  return false;
}

/** True when `address` (an IP literal) is a public unicast address. */
export function isPublicAddress(address: string): boolean {
  if (isAlwaysBlocked(address)) return false;
  const family = net.isIP(address);
  if (family === 4) return publicV4(address);
  if (family !== 6) return false;
  const g = v6Groups(address);
  if (!g) return false;
  const v4At = (hi: number, lo: number): string => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  // IPv4-mapped ::ffff:0:0/96, IPv4-translated ::ffff:0:0:0/96 (RFC 2765), IPv4-compatible ::/96 (deprecated).
  if (v6In(g, [0, 0, 0, 0, 0, 0xffff], 96) || v6In(g, [0, 0, 0, 0, 0xffff, 0], 96) || (v6In(g, [0, 0, 0, 0, 0, 0], 96) && !(g[6] === 0 && g[7] <= 1))) return publicV4(v4At(g[6], g[7]));
  if (v6In(g, [0x64, 0xff9b, 0, 0, 0, 0], 96)) return publicV4(v4At(g[6], g[7])); // well-known NAT64
  if (v6In(g, [0x2002], 16)) return publicV4(v4At(g[1], g[2])); // 6to4
  return !V6_BLOCKED.some(([prefix, bits]) => v6In(g, prefix, bits));
}

/**
 * Where each Response returned by an approved fetch came from: the ledger key
 * of the request (family, principal) and the server's own waiting time. Used
 * by `op.reportRateLimit` (GAQ-11): a report is tied to one real request.
 */
export type RateLimitContexts = WeakMap<Response, { family: string; principal: string; serverMs: number | null }>;

/**
 * The shared host rate ledger of an approved fetch (GA-8, GAQ-10 … GAQ-15):
 * every real attempt (redirect hops and retries included) passes its gate
 * and is observed. `principal`: the ledger principal of the source's
 * configured credentials, used for requests that carry a credential.
 */
/**
 * OperationContext.reportRateLimit with the engine's rules (C-1, C-2): the
 * response must be one this session's fetch returned (`contexts`), the wait a
 * finite number of ms up to MAX_REPORTED_RETRY_AFTER_MS or null, the scope
 * 'account' (default) or 'host'. Returns the effective remaining wait for the
 * response's family and principal after merging all applicable blocks. Used
 * by the coordinator and by the conformance kit's fetch seam (same rules).
 */
export function reportRateLimit(rate: Pick<FetchLedger, 'ledger' | 'contexts'>, response: unknown, report?: unknown): RateLimitReportResult {
  const context = response instanceof Response ? rate.contexts.get(response) : undefined;
  if (!context) throw new TypeError('reportRateLimit: the response was not returned by op.fetch of this session');
  if (report !== undefined && (report === null || typeof report !== 'object')) throw new TypeError('reportRateLimit: the report must be an object');
  const r = (report ?? {}) as { retryAfterMs?: unknown; scope?: unknown };
  const ms: unknown = r.retryAfterMs ?? null;
  if (ms !== null && (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0 || ms > MAX_REPORTED_RETRY_AFTER_MS)) throw new TypeError(`reportRateLimit: retryAfterMs must be a non-negative number of ms (at most ${MAX_REPORTED_RETRY_AFTER_MS}) or null`);
  const scope: unknown = r.scope ?? 'account';
  if (scope !== 'account' && scope !== 'host') throw new TypeError("reportRateLimit: scope must be 'account' or 'host'");
  const effective = rate.ledger.report(context.family, context.principal, ms, context.serverMs, scope);
  return Object.freeze({ retryAfterMs: effective.retryAfterMs });
}

export interface FetchLedger {
  ledger: HostLedger;
  principal: string;
  contexts: RateLimitContexts;
}

function parseUrl(value: string, base?: URL): URL {
  let url: URL;
  try {
    url = base ? new URL(value, base) : new URL(value);
  } catch {
    throw new FetchRefused('fetch refused: not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new FetchRefused(`fetch refused: ${url.protocol} is not http(s)`);
  if (url.username || url.password) throw new FetchRefused('fetch refused: credentials in the URL');
  return url;
}

const defaultResolve = async (host: string): Promise<Array<{ address: string; family: number }>> => dnsPromises.lookup(host, { all: true, verbatim: true });

// The address to connect to, after checking every resolved address.
async function checkedAddress(url: URL, policy: NetworkPolicy): Promise<{ address: string; family: number }> {
  return checkedHostAddress(url.hostname, url.host, policy);
}

/**
 * The checked, pinned address for `hostname` under `policy`. `shown` is what
 * an error message names (host and
 * port only, never a path). Throws an error whose message is safe to show.
 */
export async function checkedHostAddress(hostname: string, shown: string, policy: NetworkPolicy): Promise<{ address: string; family: number }> {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const allowed = policy.allowHosts.includes(host);
  let addresses: Array<{ address: string; family: number }>;
  if (net.isIP(host)) addresses = [{ address: host, family: net.isIP(host) }];
  else {
    try {
      addresses = await (policy.resolve ?? defaultResolve)(host);
    } catch {
      throw new FetchRefused(`fetch failed: ${shown} cannot be resolved`);
    }
  }
  if (addresses.length === 0) throw new FetchRefused(`fetch failed: ${shown} cannot be resolved`);
  for (const a of addresses) {
    if (isAlwaysBlocked(a.address)) throw new FetchRefused(`fetch refused: ${shown} resolves to a link-local or metadata address, which no source may reach`);
    if (!allowed && !policy.allowHosts.includes(a.address) && !isPublicAddress(a.address)) {
      throw new FetchRefused(`fetch refused: ${shown} resolves to a non-public address (an operator can allow it for this source only: operator.allowPrivateHosts)`);
    }
  }
  return addresses[0];
}

interface RawResponse {
  status: number;
  statusText: string;
  headers: Headers;
  body: Uint8Array | null;
}

// One request over a connection pinned to `target`; the body is read within `maxBytes`.
function send(url: URL, target: { address: string; family: number }, method: string, headers: Record<string, string>, body: Uint8Array | null, signal: AbortSignal, maxBytes: number, budget: FetchBudget): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const host = url.hostname.replace(/^\[|\]$/g, '');
    // Connect to the checked address only, whatever the name resolves to now.
    const lookup: net.LookupFunction = (_name, options, callback) => {
      if (options.all) callback(null, [{ address: target.address, family: target.family }]);
      else callback(null, target.address, target.family);
    };
    const request = transport.request(
      {
        protocol: url.protocol,
        hostname: host,
        ...(url.port ? { port: url.port } : {}),
        path: `${url.pathname}${url.search}`,
        method,
        headers: { ...headers, ...(body ? { 'content-length': String(body.byteLength) } : {}) },
        signal,
        ...(net.isIP(host) ? {} : { servername: host }),
        lookup,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let total = 0;
        const declared = Number(response.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxBytes) {
          response.destroy();
          reject(new FetchRefused(`fetch refused: the response has ${declared} bytes (limit ${maxBytes})`));
          return;
        }
        response.on('data', (chunk: Buffer) => {
          total += chunk.byteLength;
          if (!countDownload(budget, chunk.byteLength)) {
            response.destroy();
            reject(new FetchRefused(`fetch refused: the job download limit of ${budget.maxDownloadBytes} bytes is exceeded`));
            return;
          }
          if (total > maxBytes) {
            response.destroy();
            reject(new FetchRefused(`fetch refused: the response exceeds ${maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          const out = new Headers();
          for (const [name, value] of Object.entries(response.headers)) {
            if (value === undefined) continue;
            for (const v of Array.isArray(value) ? value : [value]) out.append(name, v);
          }
          resolve({ status: response.statusCode ?? 0, statusText: response.statusMessage ?? '', headers: out, body: method === 'HEAD' ? null : Buffer.concat(chunks) });
        });
        response.on('error', () => reject(new FetchRefused('fetch failed: the response was interrupted')));
      },
    );
    request.on('error', (error: unknown) => {
      if (signal.aborted) reject(new FetchRefused('fetch cancelled'));
      else reject(new FetchRefused(`fetch failed: ${error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'connection error'}`));
    });
    if (body) request.write(body);
    request.end();
  });
}

const NULL_BODY = [101, 103, 204, 205, 304];

export function createApprovedFetch({
  signal,
  deadline,
  limits,
  budget,
  policy = { allowHosts: [] },
  secrets = [],
  rate,
}: {
  signal: AbortSignal;
  deadline: number;
  limits: Limits;
  budget: FetchBudget;
  policy?: NetworkPolicy;
  /** Credential values: a request containing one never follows redirects. */
  secrets?: readonly string[];
  /** The shared host rate ledger; absent: no shared accounting (unit tests of the policy only). */
  rate?: FetchLedger;
}): OperationContext['fetch'] {
  const maxBytes = Math.max(limits.maxPageBytes, limits.maxMediaBytes);
  const wait = (ms: number): Promise<void> =>
    new Promise((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(new FetchRefused('fetch cancelled'));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });

  // Whatever fails inside, the error names scheme and host at most (never the
  // path, query, headers or body), has no `cause`, and is never a raw
  // network-library exception.
  const approved = async (rawUrl: string, init: FetchInit = {}): Promise<Response> => {
    const method = init.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') throw new FetchRefused('fetch refused: only GET, HEAD and POST');
    const redirectMode = redirectModeOf(init);
    const metric = init.metric;
    if (metric !== undefined && (typeof metric !== 'string' || !METRIC.test(metric))) {
      throw new FetchRefused('fetch refused: metric must match ^[a-z][a-z0-9-]{0,31}$');
    }
    const headers: Record<string, string> = {};
    if (init.headers !== undefined) {
      if (init.headers === null || typeof init.headers !== 'object') throw new FetchRefused('fetch refused: headers must be an object of strings');
      for (const [name, value] of Object.entries(init.headers)) {
        if (typeof value !== 'string' || /[\r\n]/.test(value) || /[\r\n:]/.test(name)) throw new FetchRefused('fetch refused: headers must be an object of strings');
        headers[name.toLowerCase()] = value;
      }
    }
    let body: Uint8Array | null = null;
    if (init.body !== undefined) {
      if (method !== 'POST') throw new FetchRefused('fetch refused: only POST has a body');
      body = typeof init.body === 'string' ? Buffer.from(init.body, 'utf8') : init.body instanceof Uint8Array ? init.body : null;
      if (!body) throw new FetchRefused('fetch refused: the body must be a string or bytes');
      if (body.byteLength > MAX_REQUEST_BODY_BYTES) throw new FetchRefused(`fetch refused: the request body exceeds ${MAX_REQUEST_BODY_BYTES} bytes`);
    }
    const first = parseUrl(String(rawUrl));
    const credentialed = carriesCredentials(headers, body, first.href, secrets);
    let url = first;
    let redirects = 0;
    let retries = 0;
    for (;;) {
      if (signal.aborted) throw new FetchRefused('fetch cancelled');
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new FetchRefused('fetch refused: the operation deadline passed');
      const family = hostFamily(url.hostname, url.port);
      const principal = credentialed && rate ? rate.principal : 'anon';
      // The shared ledger: a block in force fails the request (a wait of at most 2 s that fits the deadline is waited out).
      let release: () => void = () => {};
      if (rate) {
        try {
          release = await rate.ledger.gate({ family, principal, concurrency: Number.POSITIVE_INFINITY, signal, deadline, inlineWaitMs: MAX_RETRY_DELAY_MS });
        } catch (error) {
          if (error instanceof AcquisitionError && error.code === 'SOURCE_RATE_LIMITED') throw error;
          throw new FetchRefused(signal.aborted ? 'fetch cancelled' : 'fetch refused: the operation deadline passed');
        }
      }
      let raw: RawResponse;
      try {
        budget.requests += 1;
        if (budget.requests > limits.maxRequests) throw new FetchRefused(`fetch refused: more than ${limits.maxRequests} requests`);
        const target = await checkedAddress(url, policy);
        raw = await send(url, target, method, headers, body, AbortSignal.any([signal, AbortSignal.timeout(remaining)]), maxBytes, budget);
        // Opt-in timings: counts and sizes only (never the URL, headers or bodies).
        count('http.requests');
        if (metric !== undefined) count(`http.requests.${metric}`);
        count('http.bytes.up', body?.byteLength ?? 0);
        count('http.bytes.down', raw.body?.byteLength ?? 0);
      } finally {
        release();
      }
      const throttle = rate ? rate.ledger.observe(family, principal, raw.status, raw.headers) : null;
      const location = raw.headers.get('location');
      if (raw.status >= 300 && raw.status < 400 && location !== null && !credentialed && redirectMode === 'follow') {
        redirects += 1;
        if (redirects > MAX_REDIRECTS) throw new FetchRefused(`fetch refused: more than ${MAX_REDIRECTS} redirects`);
        const next = parseUrl(location, url);
        if (next.host !== first.host) throw new FetchRefused('fetch refused: redirect to another host');
        if (url.protocol === 'https:' && next.protocol !== 'https:') throw new FetchRefused('fetch refused: redirect from https to http');
        url = next;
        continue;
      }
      // A server's waiting time is never shortened (GAQ-11): a throttling response that asks for
      // more than 2 s is returned as it is, and the ledger block binds every later request.
      if (method !== 'POST' && [429, 502, 503, 504].includes(raw.status) && retries < MAX_RETRIES && (!throttle || throttle.retryAfterMs <= MAX_RETRY_DELAY_MS)) {
        retries += 1;
        const after = Number(raw.headers.get('retry-after'));
        // With a ledger block the gate waits for it; otherwise the short pause of before.
        if (!throttle) await wait(Math.min(Number.isFinite(after) && after >= 0 ? after * 1000 : 250 * retries, MAX_RETRY_DELAY_MS, Math.max(0, deadline - Date.now())));
        continue;
      }
      const response = new Response(NULL_BODY.includes(raw.status) || raw.status < 200 ? null : raw.body, { status: raw.status < 200 ? 200 : raw.status, statusText: raw.statusText, headers: raw.headers });
      Object.defineProperty(response, 'url', { value: url.href });
      Object.defineProperty(response, 'redirected', { value: redirects > 0 });
      rate?.contexts.set(response, { family, principal, serverMs: parseRetryAfter(raw.headers.get('retry-after'), Date.now()) });
      return response;
    }
  };
  return async (rawUrl: string, init?: FetchInit) => {
    try {
      return await approved(rawUrl, init);
    } catch (error) {
      if (error instanceof FetchRefused || error instanceof AcquisitionError) throw error;
      let where = 'the destination';
      try {
        const u = new URL(String(rawUrl));
        where = `${u.protocol}//${u.host}`;
      } catch {
        // not a URL: name nothing
      }
      throw new FetchRefused(signal.aborted ? 'fetch cancelled' : `fetch failed: ${where} (request error)`);
    }
  };
}
