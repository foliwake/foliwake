// S3 store adapter (releases contract §2, §9).
//
// Path-style requests signed with aws4fetch and sent through an injectable
// `fetch`, so raw statuses stay visible and faults can be injected in tests.
// No request is ever retried here: a conditional write whose outcome is
// unknown is reported as StoreError('ambiguous') and the caller resolves it
// (contract §6.6). Tokens are the ETag header exactly as the store sent it.
import { AwsClient } from 'aws4fetch';

import { performance } from 'node:perf_hooks';

import { count, countAccess, storeRequest } from '../instrumentation.js';
import { configIdentity, fetchIdentity, invalidateStoreCapabilities, setStoreIdentity } from './capability-cache.js';
import { StoreError } from './errors.js';
import { type RequestParts, encodeKey, signS3Request } from './s3-signing.js';
import { objectReads } from './s3-object-reads.js';
import { NOT_SENT_CODES, asErrorLike, describeError, errorCodes, s3ErrorCode } from './s3-errors.js';
import { tokenOfAnswer, unexpectedAnswer } from './s3-errors.js';
import { checksumChecked } from './s3-checksum.js';
import { s3Multipart } from './s3-multipart.js';
import { probeRequests } from './s3-multipart-probe.js';
import { streamedPut, throttleDelayOf } from './s3-stream-put.js';
import { fetchTransport, nodeTransport } from './s3-stream-transport.js';
import { type StoreMetrics, recordBackoff, recordLogical, recordPhysical } from './metrics.js';
import type { GetResult, HeadResult, PutCreateOnlyResult, PutIfMatchResult, Store, StreamResult } from './types.js';
import type { StoreCallOptions } from './types.js';
import type { MultipartStore, StreamPutOptions } from './types.js';

const SIGNING = Symbol('s3.internals');

interface RawResponse {
  status: number;
  headers: Headers;
  body: Buffer;
}

interface SendOptions {
  method: string;
  headers?: Record<string, string>;
  body?: Uint8Array | undefined;
  write: boolean;
  /** The caller's deadline (StoreCallOptions): no attempt starts after it, and the one in flight ends at it. */
  deadline?: AbortSignal | undefined;
}

/** A call whose caller's deadline passed before an attempt was sent: nothing of it was applied. */
function deadlineBeforeSend(op: string, key: string): StoreError {
  return new StoreError('unavailable', `${op} ${key}: the caller's deadline passed before the request was sent`);
}

/** Waits `ms`, or until `deadline` aborts: true when the wait ran to its end. */
function pause(ms: number, deadline: AbortSignal | undefined): Promise<boolean> {
  if (deadline?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const stop = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      deadline?.removeEventListener('abort', stop);
      resolve(true);
    }, ms);
    deadline?.addEventListener('abort', stop, { once: true });
  });
}

// Bucket-level requests, reachable only through ensureBucket(), and the
// probe-object delete, reachable only through deleteProbeObject().
interface S3Internals {
  headBucket(): Promise<RawResponse>;
  createBucket(): Promise<RawResponse>;
  deleteObject(key: string): Promise<RawResponse>;
}

export interface S3Store extends Store, MultipartStore {
  readonly kind: 's3';
  readonly bucket: string;
  readonly endpoint: string;
  /** The object's size and type, without its bytes. */
  head(key: string): Promise<HeadResult>;
  /** The object's bytes as a stream, so that a large one is never held in memory. `range`: an RFC 9110 `bytes=` value. */
  getStream(key: string, options?: { range?: string; signal?: AbortSignal }): Promise<StreamResult>;
  /** One create-only PUT from a stream, never held whole (s3-stream-put.ts). */
  putStreamCreateOnly(
    key: string,
    body: ReadableStream<Uint8Array>,
    options: StreamPutOptions,
  ): Promise<PutCreateOnlyResult>;
}

// The internals sit on a non-enumerable symbol property of S3 stores only.
function internalsOf(store: Store | null | undefined): S3Internals | null {
  if (!store) return null;
  const value: unknown = Reflect.get(store, SIGNING);
  if (value === null || typeof value !== 'object') return null;
  const candidate = value as Partial<S3Internals>;
  return typeof candidate.headBucket === 'function' && typeof candidate.createBucket === 'function' ? (candidate as S3Internals) : null;
}

export interface S3StoreOptions {
  endpoint: string;
  bucket: string;
  region?: string;
  accessKeyId: string;
  secretAccessKey: string;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
  throttleRetries?: number;
  throttleDelayMs?: number;
  /** Optional explicit aggregate collector (./metrics.ts); the instrumentation sink is fed either way. */
  metrics?: StoreMetrics | null;
}

// Store operations named in timing counters (`store.requests.<op>`).
const STORE_OPS: ReadonlySet<string> = new Set([
  'get',
  'putCreateOnly',
  'putIfMatch',
  'headBucket',
  'createBucket',
  'deleteObject',
  'createMultipart',
  'completeMultipart',
  'abortMultipart',
]);

export function createS3Store({
  endpoint,
  bucket,
  region = 'us-east-1',
  accessKeyId,
  secretAccessKey,
  timeoutMs = 10000,
  fetch: fetchImpl = globalThis.fetch,
  throttleRetries = 5,
  throttleDelayMs = 200,
  metrics = null,
}: S3StoreOptions): S3Store {
  if (!endpoint) throw new TypeError('createS3Store: endpoint is required');
  if (!bucket) throw new TypeError('createS3Store: bucket is required');
  const base = String(endpoint).replace(/\/+$/, '');
  // retries: 0 — aws4fetch's own fetch() retries 5xx, but we only use sign().
  const client = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region, retries: 0 });

  // The exact effective configuration (capability probe reuse, ./capability-cache.ts).
  const identity = configIdentity({ endpoint: base, bucket, region, accessKeyId, secretAccessKey, timeoutMs, throttleRetries, throttleDelayMs, fetchId: fetchIdentity(fetchImpl) });
  const bucketUrl = `${base}/${encodeURIComponent(bucket)}`;
  const objectUrl = (key: string): string => `${bucketUrl}/${encodeKey(key)}`;

  // Sends one signed request. Returns {status, headers, body: Buffer}.
  // `write` decides how a transport failure is classified.
  async function send(op: string, key: string, url: string, options: SendOptions): Promise<RawResponse> {
    const { method, headers = {}, body, write, deadline } = options;
    // A ref'd timer (unlike AbortSignal.timeout) so a pending request always
    // settles, even when nothing else keeps the event loop alive.
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DOMException(`timed out after ${timeoutMs} ms`, 'TimeoutError')),
      timeoutMs,
    );
    const atDeadline = () => controller.abort(new DOMException("the caller's deadline passed", 'TimeoutError'));
    deadline?.addEventListener('abort', atDeadline, { once: true });
    const { signal } = controller;
    try {
      return await sendWithSignal(op, key, url, { method, headers, body, write, signal });
    } finally {
      clearTimeout(timer);
      deadline?.removeEventListener('abort', atDeadline);
    }
  }

  // 429 is a throttling rejection: the request was not applied (Cloudflare R2
  // answers it to concurrent writes on one key). Retry the identical request
  // with backoff; any other status is returned to the caller unchanged. No
  // attempt and no wait goes past the caller's deadline.
  async function sendThrottled(op: string, key: string, url: string, options: SendOptions): Promise<RawResponse> {
    const start = performance.now();
    let attempts = 0;
    try {
      for (let attempt = 0; ; attempt++) {
        if (options.deadline?.aborted) throw deadlineBeforeSend(op, key);
        attempts += 1;
        const res = await send(op, key, url, options);
        if (res.status !== 429 || attempt >= throttleRetries) return res;
        const delay = throttleDelayMs * 2 ** attempt * (1 + Math.random());
        recordBackoff(delay, metrics);
        if (!(await pause(delay, options.deadline))) throw deadlineBeforeSend(op, key);
      }
    } finally {
      recordLogical({ op, key, ms: performance.now() - start, attempts }, metrics);
    }
  }

  // A bucket-level or probe-delete request: one logical call, one attempt (never retried).
  async function sendOnce(op: string, key: string, url: string, options: SendOptions): Promise<RawResponse> {
    const start = performance.now();
    try {
      return await send(op, key, url, options);
    } finally {
      recordLogical({ op, key: op === 'headBucket' || op === 'createBucket' ? null : key, ms: performance.now() - start, attempts: 1 }, metrics);
    }
  }

  async function signedRequest(op: string, key: string, url: string, parts: RequestParts): Promise<Request> {
    try {
      return await signS3Request(client, url, parts);
    } catch (error) {
      const message = `${op} ${key}: could not build request: ${describeError(error)}`;
      throw new StoreError('unavailable', message, { cause: error });
    }
  }

  async function sendWithSignal(
    op: string,
    key: string,
    url: string,
    { method, headers, body, write, signal }: Required<Omit<SendOptions, 'body' | 'deadline'>> & {
      body: Uint8Array | undefined;
      signal: AbortSignal;
    },
  ): Promise<RawResponse> {
    const request = await signedRequest(op, key, url, { method, headers, body, signal });
    let response: Response | undefined;
    let responseBody: Buffer;
    const sentAt = performance.now();
    const metricKey = op === 'headBucket' || op === 'createBucket' ? null : key;
    try {
      response = await fetchImpl(request);
      responseBody = Buffer.from(await response.arrayBuffer());
      const ms = performance.now() - sentAt;
      recordPhysical({ op, key: metricKey, status: response.status, ms, up: body?.byteLength ?? 0, down: responseBody.byteLength }, metrics);
      // Opt-in timings and spans: the operation name, counts, sizes and status only (never the key, URL or headers).
      const opName = STORE_OPS.has(op) ? op.toLowerCase() : 'other';
      storeRequest(opName, ms, response.status, responseBody.byteLength);
      count('store.requests');
      countAccess(opName, key); // repeat counter only; the key is never reported
      count(`store.requests.${opName}`);
      count('store.bytes.up', body?.byteLength ?? 0);
      count('store.bytes.down', responseBody.byteLength);
    } catch (error) {
      const ms = performance.now() - sentAt;
      recordPhysical({ op, key: metricKey, status: null, ms, up: body?.byteLength ?? 0, down: 0 }, metrics);
      storeRequest(STORE_OPS.has(op) ? op.toLowerCase() : 'other', ms, null, 0);
      const notSent = errorCodes(error).some((code) => NOT_SENT_CODES.has(code));
      const timedOut = asErrorLike(error)?.name === 'TimeoutError' || signal.aborted;
      const how = timedOut ? timeoutOf(signal) : describeError(error);
      if (write && !notSent) {
        throw new StoreError('ambiguous', `${op} ${key}: outcome unknown (${how})`, {
          cause: error,
          status: response?.status,
        });
      }
      throw new StoreError('unavailable', `${op} ${key}: store unavailable (${how})`, { cause: error });
    }
    return { status: response.status, headers: response.headers, body: responseBody };
  }

  // Why an aborted request ended: its own timeout, or the caller's deadline.
  function timeoutOf(signal: AbortSignal): string {
    const reason: unknown = signal.reason;
    return reason instanceof DOMException ? reason.message : `timed out after ${timeoutMs} ms`;
  }

  // Statuses that no branch below handles (unexpectedAnswer).
  const unexpected = (op: string, key: string, res: RawResponse, write: boolean): StoreError =>
    unexpectedAnswer(op, key, res, write, identity);
  const probes = probeRequests(sendOnce, objectUrl);
  const tokenOf = (res: RawResponse, op: string, key: string): string => tokenOfAnswer(res, op, key, identity);
  const isOwnFetch = fetchImpl === globalThis.fetch;
  const transport = isOwnFetch ? nodeTransport : fetchTransport(fetchImpl);
  const streaming = { timeoutMs, metrics, objectUrl, transport, countsSent: isOwnFetch };
  const completionProbe = { identity, remove: probes.remove, store: () => store };

  const readContext = { timeoutMs, throttleRetries, throttleDelayMs, metrics, objectUrl, fetch: fetchImpl };
  const answers = { unexpected, tokenOf, request: sendThrottled, get: (key: string) => store.get(key) };
  const reads = objectReads({ ...readContext, ...answers, sign: signedRequest });

  const store: S3Store = {
    kind: 's3',
    bucket,
    endpoint: base,

    async get(key, { signal }: StoreCallOptions = {}): Promise<GetResult> {
      const res = await sendThrottled('get', key, objectUrl(key), { method: 'GET', write: false, deadline: signal });
      if (res.status === 200) {
        return {
          status: 'ok',
          body: res.body,
          token: tokenOf(res, 'get', key),
          contentType: res.headers.get('content-type'),
        };
      }
      if (res.status === 404) {
        const code = s3ErrorCode(res.body.toString('utf8'));
        // A missing bucket is a misconfiguration, never "the key is absent".
        if (code === 'NoSuchBucket') throw unexpected('get', key, res, false);
        return { status: 'missing' };
      }
      throw unexpected('get', key, res, false);
    },

    getIfNoneMatch: (key, etag) => reads.getIfNoneMatch(key, etag),
    head: (key) => reads.head(key),
    getStream: (key, options) => reads.getStream(key, options),

    async putCreateOnly(
      key,
      bytes,
      contentType = 'application/octet-stream',
      { signal }: StoreCallOptions = {},
    ): Promise<PutCreateOnlyResult> {
      const res = await sendThrottled('putCreateOnly', key, objectUrl(key), {
        method: 'PUT',
        headers: { 'If-None-Match': '*', 'Content-Type': contentType },
        body: Buffer.from(bytes),
        write: true,
        deadline: signal,
      });
      if (res.status === 200) return { status: 'created', token: tokenOf(res, 'putCreateOnly', key) };
      if (res.status === 412) return { status: 'exists' };
      throw unexpected('putCreateOnly', key, res, true);
    },

    throttleDelay: throttleDelayOf({ throttleRetries, throttleDelayMs, metrics }),
    putStreamCreateOnly: streamedPut({
      ...streaming,
      sign: (key, parts) => signedRequest('putStreamCreateOnly', key, objectUrl(key), parts),
      tokenOf: (answer, key) => tokenOf(answer, 'putStreamCreateOnly', key),
      unexpected: (answer, key, write) => unexpected('putStreamCreateOnly', key, answer, write),
      invalidate: () => invalidateStoreCapabilities(identity),
      checksumChecked: () => checksumChecked({ identity, ...probes }),
    }),
    ...s3Multipart({ ...streaming, request: sendThrottled, sign: signedRequest, tokenOf, unexpected }, completionProbe),

    async putIfMatch(
      key,
      bytes,
      token,
      contentType = 'application/json',
      { signal }: StoreCallOptions = {},
    ): Promise<PutIfMatchResult> {
      if (typeof token !== 'string' || token === '') {
        throw new TypeError(`putIfMatch ${key}: token must be a non-empty string`);
      }
      const res = await sendThrottled('putIfMatch', key, objectUrl(key), {
        method: 'PUT',
        headers: { 'If-Match': token, 'Content-Type': contentType },
        body: Buffer.from(bytes),
        write: true,
        deadline: signal,
      });
      if (res.status === 200) return { status: 'ok', token: tokenOf(res, 'putIfMatch', key) };
      if (res.status === 412) return { status: 'precondition_failed' };
      if (res.status === 404) {
        const code = s3ErrorCode(res.body.toString('utf8'));
        if (code === 'NoSuchBucket') throw unexpected('putIfMatch', key, res, false);
        return { status: 'missing' };
      }
      throw unexpected('putIfMatch', key, res, true);
    },
  };

  const internals: S3Internals = {
    async headBucket() {
      return sendOnce('headBucket', bucket, bucketUrl, { method: 'HEAD', write: false });
    },
    async createBucket() {
      return sendOnce('createBucket', bucket, bucketUrl, { method: 'PUT', write: true });
    },
    async deleteObject(key: string) {
      return sendOnce('deleteObject', key, objectUrl(key), { method: 'DELETE', write: true });
    },
  };
  Object.defineProperty(store, SIGNING, {
    enumerable: false,
    value: internals,
  });
  setStoreIdentity(store, identity);

  return store;
}

/** The only prefix deleteProbeObject() accepts (capability probes). */
export const PROBE_PREFIX = '_probe/';

// Deletes one object written by a capability probe. The store interface has
// no delete on purpose (releases are immutable); this exists only so the admin
// write-permission check can remove its own test objects. Any key outside
// `_probe/` is refused before a request is sent. S3 answers 204 for an absent
// key as well, so success does not prove the key existed; the caller verifies
// with a GET that it is gone. Non-S3 stores: TypeError.
export async function deleteProbeObject(store: Store, key: string): Promise<void> {
  if (typeof key !== 'string' || !key.startsWith(PROBE_PREFIX) || key.includes('..')) {
    throw new TypeError(`deleteProbeObject: refusing key outside ${PROBE_PREFIX}: ${JSON.stringify(key)}`);
  }
  const internals = internalsOf(store);
  if (!internals) throw new TypeError('deleteProbeObject: not an S3 store');
  const res = await internals.deleteObject(key);
  if (res.status === 204 || res.status === 200 || res.status === 404) return;
  const code = s3ErrorCode(res.body.toString('utf8'));
  throw new StoreError('unavailable', `deleteObject ${key}: HTTP ${res.status}${code ? ` ${code}` : ''}`, { status: res.status });
}

// Creates the bucket if it does not exist. Idempotent. No-op for non-S3 stores.
// Returns {bucket, created}. With `create: false` a missing bucket is an error
// instead: only `init` may create one, so a typo in a bucket name is reported
// rather than turned into a new, empty bucket.
export async function ensureBucket(store: Store, { create = true }: { create?: boolean } = {}): Promise<{ bucket: string | null; created: boolean }> {
  const internals = internalsOf(store);
  if (!internals) return { bucket: null, created: false };
  const s3 = store as S3Store; // only S3 stores carry the internals (internalsOf above)
  const head = await internals.headBucket();
  if (head.status === 200) return { bucket: s3.bucket, created: false };
  invalidateStoreCapabilities(store); // the bucket is not what a probe saw
  if (head.status !== 404) {
    throw new StoreError('unavailable', `ensureBucket ${s3.bucket}: HEAD returned HTTP ${head.status}`, {
      status: head.status,
    });
  }
  if (!create) {
    throw new StoreError(
      'missing_bucket',
      `Bucket ${s3.bucket} does not exist at ${s3.endpoint}. \`init\` creates it; otherwise check the bucket name for a typo. Nothing was created.`,
      { status: 404 },
    );
  }
  const created = await internals.createBucket();
  if (created.status === 200) return { bucket: s3.bucket, created: true };
  const code = s3ErrorCode(created.body.toString('utf8'));
  if (created.status === 409 && code === 'BucketAlreadyOwnedByYou') return { bucket: s3.bucket, created: false };
  throw new StoreError('unavailable', `ensureBucket ${s3.bucket}: HTTP ${created.status}${code ? ` ${code}` : ''}`, {
    status: created.status,
  });
}

