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
import { type RequestParts, signS3Request } from './s3-signing.js';
import { answerOfStreamedGet, headSizeOf } from './s3-streams.js';
import { NOT_SENT_CODES, asErrorLike, describeError, errorCodes, s3ErrorCode } from './s3-errors.js';
import { checksumChecked, forgetChecksumDecision } from './s3-checksum.js';
import { streamedPut, throttleDelayOf } from './s3-stream-put.js';
import { fetchTransport, nodeTransport } from './s3-stream-transport.js';
import { type StoreMetrics, recordBackoff, recordLogical, recordPhysical } from './metrics.js';
import type { ConditionalGetResult, GetResult, HeadResult, PutCreateOnlyResult, PutIfMatchResult, Store, StreamResult } from './types.js';
import type { StreamPutOptions } from './types.js';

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
}

// Bucket-level requests, reachable only through ensureBucket(), and the
// probe-object delete, reachable only through deleteProbeObject().
interface S3Internals {
  headBucket(): Promise<RawResponse>;
  createBucket(): Promise<RawResponse>;
  deleteObject(key: string): Promise<RawResponse>;
}

export interface S3Store extends Store {
  readonly kind: 's3';
  readonly bucket: string;
  readonly endpoint: string;
  /** The object's size and type, without its bytes. */
  head(key: string): Promise<HeadResult>;
  /** The object's bytes as a stream, so that a large one is never held in memory. `range`: an RFC 9110 `bytes=` value. */
  getStream(key: string, options?: { range?: string }): Promise<StreamResult>;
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
]);

// Statuses that no branch of the adapter handles.
function unexpectedAnswer(op: string, key: string, res: RawResponse, write: boolean, identity: string): StoreError {
  const code = s3ErrorCode(res.body.toString('utf8'));
  const detail = `${op} ${key}: HTTP ${res.status}${code ? ` ${code}` : ''}`;
  // The store or its configuration is not what a capability probe saw: the next operation probes again.
  const isMisconfigured = [400, 401, 403, 405, 501].includes(res.status) || code === 'NoSuchBucket';
  if (isMisconfigured) invalidateStoreCapabilities(identity);
  if (isMisconfigured) forgetChecksumDecision(identity);
  if (res.status === 501) {
    return new StoreError('unsupported', `${detail} (store does not implement this request)`, { status: res.status });
  }
  if (write && (res.status >= 500 || res.status === 409)) {
    return new StoreError('ambiguous', `${detail} (write outcome unknown)`, { status: res.status });
  }
  // 5xx on a read, or a 4xx rejection (auth, bad request, missing bucket):
  // nothing was applied.
  return new StoreError('unavailable', detail, { status: res.status });
}

// An answer's version token: its ETag. A store that sends none breaks the contract (C2/C8): probe again.
function tokenOfAnswer(res: RawResponse, op: string, key: string, identity: string): string {
  const etag = res.headers.get('etag');
  if (etag === null || etag === '') {
    invalidateStoreCapabilities(identity);
    throw new StoreError('unsupported', `${op} ${key}: store returned no ETag`, { status: res.status });
  }
  return etag;
}

// An error's body is small, and says whether the bucket is missing.
async function bufferedForError(response: Response): Promise<RawResponse> {
  return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
}

function encodeKey(key: string): string {
  if (typeof key !== 'string' || key === '' || key.startsWith('/')) {
    throw new TypeError(`Invalid store key: ${JSON.stringify(key)}`);
  }
  return key.split('/').map(encodeURIComponent).join('/');
}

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
  async function send(op: string, key: string, url: string, { method, headers = {}, body, write }: SendOptions): Promise<RawResponse> {
    // A ref'd timer (unlike AbortSignal.timeout) so a pending request always
    // settles, even when nothing else keeps the event loop alive.
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DOMException(`timed out after ${timeoutMs} ms`, 'TimeoutError')),
      timeoutMs,
    );
    const { signal } = controller;
    try {
      return await sendWithSignal(op, key, url, { method, headers, body, write, signal });
    } finally {
      clearTimeout(timer);
    }
  }

  // 429 is a throttling rejection: the request was not applied (Cloudflare R2
  // answers it to concurrent writes on one key). Retry the identical request
  // with backoff; any other status is returned to the caller unchanged.
  async function sendThrottled(op: string, key: string, url: string, options: SendOptions): Promise<RawResponse> {
    const start = performance.now();
    let attempts = 0;
    try {
      for (let attempt = 0; ; attempt++) {
        attempts += 1;
        const res = await send(op, key, url, options);
        if (res.status !== 429 || attempt >= throttleRetries) return res;
        const delay = throttleDelayMs * 2 ** attempt * (1 + Math.random());
        recordBackoff(delay, metrics);
        await new Promise((resolve) => setTimeout(resolve, delay));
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
    { method, headers, body, write, signal }: Required<Omit<SendOptions, 'body'>> & { body: Uint8Array | undefined; signal: AbortSignal },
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
      const how = asErrorLike(error)?.name === 'TimeoutError' || signal.aborted ? `timed out after ${timeoutMs} ms` : describeError(error);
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

  // Statuses that no branch below handles (unexpectedAnswer).
  const unexpected = (op: string, key: string, res: RawResponse, write: boolean): StoreError =>
    unexpectedAnswer(op, key, res, write, identity);
  // The checksum probe's own requests (s3-checksum.ts).
  const probePut = (key: string, body: Uint8Array, headers: Record<string, string>) =>
    sendOnce('checksumProbe', key, objectUrl(key), { method: 'PUT', headers, body, write: true });
  const probeRemove = (key: string) =>
    sendOnce('deleteObject', key, objectUrl(key), { method: 'DELETE', write: true });
  const tokenOf = (res: RawResponse, op: string, key: string): string => tokenOfAnswer(res, op, key, identity);

  // A read whose body stays unread: the timeout covers the wait for the headers only, because a
  // large object may take far longer to arrive than any request should take to start.
  async function sendForHeaders(op: string, key: string, method: string, headers: Record<string, string>): Promise<Response> {
    const start = performance.now();
    let attempts = 0;
    try {
      for (let attempt = 0; ; attempt++) {
        attempts += 1;
        const response = await sendOnceForHeaders(op, key, method, headers);
        if (response.status !== 429 || attempt >= throttleRetries) return response;
        await response.body?.cancel();
        const delay = throttleDelayMs * 2 ** attempt * (1 + Math.random());
        recordBackoff(delay, metrics);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    } finally {
      recordLogical({ op, key, ms: performance.now() - start, attempts }, metrics);
    }
  }

  async function sendOnceForHeaders(op: string, key: string, method: string, headers: Record<string, string>): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException(`timed out after ${timeoutMs} ms`, 'TimeoutError')), timeoutMs);
    const sentAt = performance.now();
    try {
      const request = await signedRequest(op, key, objectUrl(key), { method, headers, body: undefined, signal: controller.signal });
      const response = await fetchImpl(request);
      const down = Number(response.headers.get('content-length') ?? 0);
      recordPhysical({ op, key, status: response.status, ms: performance.now() - sentAt, up: 0, down }, metrics);
      return response;
    } catch (error) {
      if (error instanceof StoreError) throw error;
      recordPhysical({ op, key, status: null, ms: performance.now() - sentAt, up: 0, down: 0 }, metrics);
      throw new StoreError('unavailable', `${op} ${key}: store unavailable (${describeError(error)})`, { cause: error });
    } finally {
      clearTimeout(timer);
    }
  }

  const store: S3Store = {
    kind: 's3',
    bucket,
    endpoint: base,

    async get(key): Promise<GetResult> {
      const res = await sendThrottled('get', key, objectUrl(key), { method: 'GET', write: false });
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

    // A 304 counts only when the answer states exactly the strong tag asked about: RFC 9110 compares
    // If-None-Match weakly, and a weak validator (W/"…") does not promise identical bytes
    // (§8.8.1, §13.1.2); a 304 without an ETag cannot show which comparison matched. Any other
    // 304 is "unknown": the object is read with get() and its SHA-256 compared by the caller.
    async getIfNoneMatch(key, etag): Promise<ConditionalGetResult> {
      if (typeof etag !== 'string' || !/^"[^"]+"$/.test(etag)) throw new TypeError(`getIfNoneMatch ${key}: etag must be a strong entity tag ("…")`);
      const res = await sendThrottled('get', key, objectUrl(key), { method: 'GET', headers: { 'If-None-Match': etag }, write: false });
      if (res.status === 304) {
        const stated = res.headers.get('etag');
        if (stated === etag) {
          count('store.not-modified');
          return { status: 'not_modified' };
        }
        return store.get(key);
      }
      if (res.status === 200) return { status: 'ok', body: res.body, token: tokenOf(res, 'get', key), contentType: res.headers.get('content-type') };
      if (res.status === 404) {
        // A missing bucket is a misconfiguration, never "the key is absent".
        if (s3ErrorCode(res.body.toString('utf8')) === 'NoSuchBucket') throw unexpected('get', key, res, false);
        return { status: 'missing' };
      }
      throw unexpected('get', key, res, false);
    },

    async head(key): Promise<HeadResult> {
      const response = await sendForHeaders('head', key, 'HEAD', {});
      if (response.status === 404) return { status: 'missing' };
      if (response.status !== 200) throw unexpected('head', key, await bufferedForError(response), false);
      return { status: 'ok', size: headSizeOf(response, key), contentType: response.headers.get('content-type') };
    },

    async getStream(key, { range } = {}): Promise<StreamResult> {
      const response = await sendForHeaders('get', key, 'GET', range ? { Range: range } : {});
      const isAnswered = response.status === 200 || response.status === 206 || response.status === 416;
      if (isAnswered) return answerOfStreamedGet({ key, range, head: () => store.head(key) }, response);
      const error = await bufferedForError(response);
      const isMissingKey = response.status === 404 && s3ErrorCode(error.body.toString('utf8')) !== 'NoSuchBucket';
      if (isMissingKey) return { status: 'missing' };
      throw unexpected('get', key, error, false);
    },

    async putCreateOnly(key, bytes, contentType = 'application/octet-stream'): Promise<PutCreateOnlyResult> {
      const res = await sendThrottled('putCreateOnly', key, objectUrl(key), {
        method: 'PUT',
        headers: { 'If-None-Match': '*', 'Content-Type': contentType },
        body: Buffer.from(bytes),
        write: true,
      });
      if (res.status === 200) return { status: 'created', token: tokenOf(res, 'putCreateOnly', key) };
      if (res.status === 412) return { status: 'exists' };
      throw unexpected('putCreateOnly', key, res, true);
    },

    throttleDelay: throttleDelayOf({ throttleRetries, throttleDelayMs, metrics }),
    putStreamCreateOnly: streamedPut({
      timeoutMs,
      metrics,
      objectUrl,
      transport: fetchImpl === globalThis.fetch ? nodeTransport : fetchTransport(fetchImpl),
      sign: (key, parts) => signedRequest('putStreamCreateOnly', key, objectUrl(key), parts),
      tokenOf: (answer, key) => tokenOf(answer, 'putStreamCreateOnly', key),
      unexpected: (answer, key, write) => unexpected('putStreamCreateOnly', key, answer, write),
      invalidate: () => invalidateStoreCapabilities(identity),
      checksumChecked: () => checksumChecked({ identity, put: probePut, remove: probeRemove }),
      countsSent: fetchImpl === globalThis.fetch,
    }),

    async putIfMatch(key, bytes, token, contentType = 'application/json'): Promise<PutIfMatchResult> {
      if (typeof token !== 'string' || token === '') {
        throw new TypeError(`putIfMatch ${key}: token must be a non-empty string`);
      }
      const res = await sendThrottled('putIfMatch', key, objectUrl(key), {
        method: 'PUT',
        headers: { 'If-Match': token, 'Content-Type': contentType },
        body: Buffer.from(bytes),
        write: true,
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

