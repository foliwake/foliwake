// Streaming HTTPS client of the engine's provider adapters (design §2.1
// client.ts, §2.8; decisions GA-8, GAQ-15).
//
// - https only, to port 443 or one of the source's operator `httpsPorts`;
//   every destination checked and the connection pinned to the checked
//   address (checkedHostAddress, shared with the approved fetch: public
//   addresses unless the operator allowlists the host; link-local and
//   metadata addresses never); TLS verification always on;
// - NEVER follows a redirect: a 3xx is returned to the adapter, which refuses
//   it or (GitHub tarball → codeload only) checks it and makes a new request;
// - every attempt passes the shared host ledger's gate (blocks, buckets,
//   concurrency) and is observed (windows, throttling); a throttling response
//   becomes SOURCE_RATE_LIMITED with retryAfterMs — after at most one inline
//   wait-and-retry of the SAME request when the server's wait is short and
//   fits the deadline; never another endpoint, host, method or token;
// - every attempt counts against the job's request budget, every received
//   wire byte against its download budget (shared with op.fetch, GAC-7);
// - per-chunk idle timeout, the operation's deadline and cancellation destroy
//   the socket;
// - errors name scheme and host only.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Transform, type Readable } from 'node:stream';

import { type FetchBudget, type NetworkPolicy, checkedHostAddress, countDownload } from '../approved-fetch.js';
import type { SecretSet } from '../secrets.js';
import { AcquisitionError, cancelled, deadlinePassed, fail } from './errors.js';
import { type BucketSpec, type HostLedger, type Throttle, hostFamily } from './ledger.js';

/**
 * TEST-ONLY seam (design §5.2): connects the fixed provider host names to a
 * local emulator and trusts its test CA. Reachable only through
 * SyncOptions.testSeams (never from settings, the CLI or runtime
 * configuration). The URL, Host header and TLS server name stay the real
 * names; only the connection target and the trusted CA change.
 */
export interface AcquisitionTestSeam {
  connect: Readonly<Record<string, { address: string; port: number }>>;
  /** PEM of the emulator's CA. */
  ca?: string;
  /** Idle timeout override (ms). */
  idleMs?: number;
}

export interface ClientContext {
  signal: AbortSignal;
  /** Epoch ms. */
  deadline: number;
  /** The job's shared budget (requests and downloaded bytes, also used by op.fetch). */
  budget: FetchBudget;
  maxRequests: number;
  policy: NetworkPolicy;
  /** Operator `httpsPorts` of the source (443 is always allowed). */
  httpsPorts: readonly number[];
  secrets: SecretSet;
  ledger: HostLedger;
  /** Per-chunk idle timeout (ms). */
  idleMs: number;
  /** A throttling response whose wait is at most this is retried once inline (ms). */
  maxInlineRetryAfterMs: number;
  seam?: AcquisitionTestSeam | undefined;
  /** Redacted request log lines ("GET host status"), for tests and diagnostics. */
  log?: string[];
  /** Counts this client's real attempts (the acquisition report). */
  counter?: { n: number };
}

export interface HttpRequest {
  url: string;
  method?: 'GET' | 'POST' | 'HEAD';
  headers?: Record<string, string>;
  body?: Uint8Array;
  /** Ledger principal of this request ('anon' when it carries no credential). */
  principal: string;
  /** Engine-declared concurrency limit of the host family. */
  concurrency: number;
  bucket?: BucketSpec;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  url: URL;
  /** Counted, idle-timed body; destroy it when not needed (drain()). */
  body: Readable;
}

export const DEFAULT_IDLE_MS = 30_000;
export const DEFAULT_MAX_INLINE_RETRY_AFTER_MS = 10_000;

const shown = (url: URL): string => `${url.protocol}//${url.host}`;

function flatHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    out[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
  }
  return out;
}

// One attempt: gate, count, connect, headers. The body is returned unread.
async function attempt(ctx: ClientContext, url: URL, request: HttpRequest, inlineWaitMs: number): Promise<HttpResponse & { throttle: Throttle | null }> {
  const family = hostFamily(url.hostname, url.port);
  const release = await ctx.ledger.gate({ family, principal: request.principal, concurrency: request.concurrency, ...(request.bucket ? { bucket: request.bucket } : {}), signal: ctx.signal, deadline: ctx.deadline, inlineWaitMs });
  let handedOver = false;
  try {
    if (ctx.signal.aborted) throw cancelled();
    const remaining = ctx.deadline - Date.now();
    if (remaining <= 0) throw deadlinePassed();
    ctx.budget.requests += 1;
    if (ctx.counter) ctx.counter.n += 1;
    if (ctx.budget.requests > ctx.maxRequests) throw fail('SOURCE_LIMIT_EXCEEDED', `more than ${ctx.maxRequests} requests: the job's request budget is exhausted`, { retryable: false });
    const mapped = ctx.seam?.connect[url.hostname.toLowerCase()];
    let target: { address: string; family: number; port: number };
    if (mapped) target = { address: mapped.address, family: net.isIP(mapped.address) || 4, port: mapped.port };
    else {
      try {
        const checked = await checkedHostAddress(url.hostname, url.host, ctx.policy);
        target = { ...checked, port: url.port ? Number(url.port) : 443 };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'refused';
        throw /cannot be resolved/.test(message) ? fail('SOURCE_UNAVAILABLE', `${shown(url)} cannot be resolved`, { retryable: true }) : fail('SOURCE_UNAVAILABLE', message.replace(/^fetch /, 'request '), { retryable: false });
      }
    }
    const response = await send(ctx, url, target, request, remaining);
    const throttle = ctx.ledger.observe(family, request.principal, response.status, response.headers);
    ctx.log?.push(`${request.method ?? 'GET'} ${url.hostname} ${response.status}`);
    // The slot is held until the body is finished or destroyed.
    response.body.once('close', release);
    handedOver = true;
    return { ...response, throttle };
  } finally {
    if (!handedOver) release();
  }
}

function send(ctx: ClientContext, url: URL, target: { address: string; family: number; port: number }, request: HttpRequest, remaining: number): Promise<HttpResponse> {
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(remaining)]);
  const idleMs = ctx.seam?.idleMs ?? ctx.idleMs;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const lookup: net.LookupFunction = (_name, options, callback) => {
    if (options.all) callback(null, [{ address: target.address, family: target.family }]);
    else callback(null, target.address, target.family);
  };
  const method = request.method ?? 'GET';
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    const failWith = (error: AcquisitionError): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const networkError = (error: unknown): AcquisitionError => {
      if (ctx.signal.aborted) return cancelled();
      if (timedOut) return fail('SOURCE_UNAVAILABLE', `idle timeout: ${shown(url)} did not answer`, { retryable: true });
      if (signal.aborted) return deadlinePassed();
      if (error instanceof AcquisitionError) return error;
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'connection error';
      return fail('SOURCE_UNAVAILABLE', `request to ${shown(url)} failed (${code})`, { retryable: true });
    };
    const req = https.request(
      {
        protocol: 'https:',
        hostname: host,
        port: target.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers: { 'user-agent': 'foliwake-acquisition/1', host: url.host, ...request.headers, ...(request.body ? { 'content-length': String(request.body.byteLength) } : {}) },
        signal,
        servername: net.isIP(host) ? undefined : host,
        lookup,
        agent: false,
        rejectUnauthorized: true,
        ...(ctx.seam?.ca ? { ca: ctx.seam.ca } : {}),
      },
      (res) => {
        let idle: NodeJS.Timeout | null = null;
        const counter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            arm();
            if (!countDownload(ctx.budget, chunk.byteLength)) return callback(fail('SOURCE_LIMIT_EXCEEDED', `the job received more than its download limit of ${ctx.budget.maxDownloadBytes} bytes`, { retryable: false }));
            callback(null, chunk);
          },
        });
        const arm = (): void => {
          if (idle) clearTimeout(idle);
          idle = setTimeout(() => {
            const error = fail('SOURCE_UNAVAILABLE', `idle timeout: ${shown(url)} stopped sending`, { retryable: true });
            res.destroy(error);
            counter.destroy(error);
          }, idleMs);
        };
        const stop = (): void => {
          if (idle) clearTimeout(idle);
          idle = null;
        };
        arm();
        // Errors reach the consumer through the stream (its iterator rethrows them); never an uncaught exception.
        counter.on('error', () => {});
        res.on('error', (error) => counter.destroy(networkError(error)));
        res.on('aborted', () => counter.destroy(networkError(new Error('aborted'))));
        res.pipe(counter);
        counter.on('close', () => {
          stop();
          if (!res.destroyed && !res.complete) res.destroy();
        });
        counter.on('end', stop);
        settled = true;
        resolve({ status: res.statusCode ?? 0, headers: flatHeaders(res.headers), url, body: counter });
      },
    );
    req.setTimeout(idleMs, () => {
      timedOut = true;
      req.destroy();
    });
    req.on('error', (error) => failWith(networkError(error)));
    if (request.body) req.write(request.body);
    req.end();
  });
}

/**
 * One request, never following a redirect. A throttling response fails with
 * SOURCE_RATE_LIMITED unless its wait is at most maxInlineRetryAfterMs and
 * fits the deadline: then the same request is repeated once after the wait.
 */
export async function request(ctx: ClientContext, req: HttpRequest): Promise<HttpResponse> {
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    throw fail('SOURCE_INVALID_OUTPUT', 'refused: not a valid URL', { retryable: false });
  }
  if (url.protocol !== 'https:') throw fail('SOURCE_UNSUPPORTED', `refused: ${url.protocol} is not https (${url.host})`, { retryable: false });
  if (url.username || url.password) throw fail('SOURCE_UNSUPPORTED', 'refused: credentials in a URL', { retryable: false });
  if (url.port && !ctx.httpsPorts.includes(Number(url.port))) throw fail('SOURCE_UNSUPPORTED', `refused: port ${url.port} of ${url.hostname} is neither 443 nor one of the source's operator httpsPorts`, { retryable: false });
  let retried = false;
  let inline = 0;
  for (;;) {
    const response = await attempt(ctx, url, req, inline);
    if (!response.throttle) return response;
    drain(response);
    const wait = response.throttle.retryAfterMs;
    if (!retried && wait <= ctx.maxInlineRetryAfterMs && Date.now() + wait < ctx.deadline) {
      retried = true;
      inline = wait + 1;
      continue;
    }
    throw fail('SOURCE_RATE_LIMITED', `${shown(url)} is rate limiting requests (HTTP ${response.status}); no other endpoint is tried`, { retryAfterMs: wait });
  }
}

/** Reads a whole small body, at most `max` bytes (else SOURCE_LIMIT_EXCEEDED). */
export async function readAll(response: HttpResponse, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  try {
    for await (const chunk of response.body as AsyncIterable<Buffer>) {
      n += chunk.byteLength;
      if (n > max) throw fail('SOURCE_LIMIT_EXCEEDED', `the response of ${shown(response.url)} is larger than ${max} bytes`, { retryable: false });
      chunks.push(chunk);
    }
  } catch (error) {
    response.body.destroy();
    if (error instanceof AcquisitionError) throw error;
    throw fail('SOURCE_UNAVAILABLE', `the response of ${shown(response.url)} was interrupted`, { retryable: true });
  }
  return Buffer.concat(chunks);
}

/** A JSON body of at most `max` bytes. */
export async function readJson(response: HttpResponse, max: number): Promise<unknown> {
  const bytes = await readAll(response, max);
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw fail('SOURCE_UNAVAILABLE', `${shown(response.url)} answered with invalid JSON`, { retryable: true });
  }
}

/** Discards a body (the connection closes; the ledger slot is released). */
export function drain(response: HttpResponse): void {
  response.body.on('error', () => {});
  response.body.destroy();
}
