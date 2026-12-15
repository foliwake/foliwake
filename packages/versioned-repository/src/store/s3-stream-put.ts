// The streamed create-only PUT of an S3 store (s3.ts putStreamCreateOnly; streaming put contract, file-layer §6.2).
//
// One PutObject with Content-Length, If-None-Match: * and the body's SHA-256 as its signed payload hash
// (X-Amz-Content-Sha256): the headers putCreateOnly sends, which the capability probe (C1) checks, with the body
// streamed; plus x-amz-checksum-sha256 where the store checks that header (s3-checksum.ts decides it once per
// configuration), so that the store refuses other bytes itself (SeaweedFS 4.48 checks the checksum header, not the
// payload hash: test/store/s3-stream-put.test.js). Whatever the store checks, the body is the guarded stream of
// stream-body.ts: it fails, and no complete body ever arrives, when it is not what was declared; a 200 before the
// whole body was taken and written is a broken store, never `created`. A request is never retried here (a stream
// is read once; a caller with the file opens it again: immutable.ts). Its timeout is an idle timeout: it restarts
// whenever body bytes pass on, and then covers the wait for the answer, because a large body takes far longer to
// send than any request should take to start.
import { performance } from 'node:perf_hooks';

import { count, storeRequest } from '../instrumentation.js';
import { StoreError } from './errors.js';
import { type StoreMetrics, recordBackoff, recordLogical, recordPhysical } from './metrics.js';
import { checksumHeader } from './s3-checksum.js';
import { NOT_SENT_CODES, asErrorLike, describeError, errorCodes } from './s3-errors.js';
import type { RequestParts } from './s3-signing.js';
import type { StreamTransport, StreamedAnswer } from './s3-stream-transport.js';
import { type GuardedBody, declarationOf, guardedBody } from './stream-body.js';
import type { PutCreateOnlyResult, StreamPutOptions } from './types.js';

/** An abort signal that fires after `timeoutMs` without `touch()`. */
export interface IdleAbort {
  readonly signal: AbortSignal;
  touch(): void;
  stop(): void;
}

export function idleAbort(timeoutMs: number): IdleAbort {
  const controller = new AbortController();
  const fire = () => controller.abort(new DOMException(`idle for ${timeoutMs} ms`, 'TimeoutError'));
  let timer = setTimeout(fire, timeoutMs);
  return {
    signal: controller.signal,
    touch() {
      clearTimeout(timer);
      timer = setTimeout(fire, timeoutMs);
    },
    stop: () => clearTimeout(timer),
  };
}

/** The headers of the PUT: conditional, sized, typed, and carrying the payload's SHA-256. */
export function streamedPutHeaders({ bytes, sha256, contentType }: StreamPutOptions): Record<string, string> {
  return {
    'If-None-Match': '*',
    'Content-Type': contentType ?? 'application/octet-stream',
    'Content-Length': String(bytes),
    'X-Amz-Content-Sha256': sha256,
  };
}

const notStored = (label: string, how: string, cause: unknown) =>
  new StoreError('unavailable', `${label}: failed before the whole body was sent (${how}); nothing was stored`, {
    cause,
  });

/**
 * The StoreError of a PUT whose request failed: the body's own failure (nothing was stored); 'unavailable' when the
 * error proves the request never left this process, or while the body was not complete (a store keeps no object of a
 * partial Content-Length body); otherwise 'ambiguous' (the store may have stored it).
 */
export function streamedPutFailure(guarded: GuardedBody, label: string, how: string, cause: unknown): StoreError {
  const failure = guarded.failure();
  if (failure) return failure;
  if (cause instanceof StoreError) return cause; // signing: nothing was sent
  const neverSent = errorCodes(cause).some((code) => NOT_SENT_CODES.has(code));
  if (neverSent || !guarded.complete()) return notStored(label, how, cause);
  return new StoreError('ambiguous', `${label}: outcome unknown (${how})`, { cause });
}

/** What a streamed PUT needs of its S3 store (s3.ts). */
export interface StreamedPutDeps {
  timeoutMs: number;
  metrics: StoreMetrics | null;
  objectUrl(key: string): string;
  transport: StreamTransport;
  sign(key: string, parts: RequestParts): Promise<Request>;
  tokenOf(answer: StreamedAnswer, key: string): string;
  unexpected(answer: StreamedAnswer, key: string, write: boolean): StoreError;
  /** The store broke the contract: the next operation probes it again. */
  invalidate(): void;
  /** Whether the store checks x-amz-checksum-sha256 (s3-checksum.ts). */
  checksumChecked(): Promise<boolean>;
  /** True: the transport counts the body bytes it wrote (node:http); false: the bytes its reader took count. */
  countsSent: boolean;
}

/** One request as the metrics see it: its status (null: no answer), time, bytes sent and received. */
interface SentRequest {
  status: number | null;
  ms: number;
  up: number;
  down: number;
}

/** What any streamed request needs of its S3 store: the PUT of an object, or of a part (s3-multipart.ts). */
export type StreamedSendDeps = Pick<StreamedPutDeps, 'timeoutMs' | 'metrics' | 'transport' | 'countsSent'>;

/** One streamed request: its key and label, the operation the metrics count it as, its headers, its signing. */
export interface StreamedRequest {
  key: string;
  label: string;
  op: string;
  headers: Record<string, string>;
  sign(parts: RequestParts): Promise<Request>;
}

// Counted as one physical and one logical request of its operation in the metrics and timings.
function recordStreamed(deps: StreamedSendDeps, { key, op }: StreamedRequest, sent: SentRequest) {
  const { status, ms, up, down } = sent;
  recordPhysical({ op, key, status, ms, up, down }, deps.metrics);
  recordLogical({ op, key, ms, attempts: 1 }, deps.metrics);
  storeRequest(op.toLowerCase(), ms, status, down);
  count('store.requests');
  count(`store.requests.${op.toLowerCase()}`);
  count('store.bytes.up', up);
  count('store.bytes.down', down);
}

// The headers, with the checksum where this store checks it (s3-checksum.ts).
async function headersFor(deps: StreamedPutDeps, declared: StreamPutOptions): Promise<Record<string, string>> {
  const checked = await deps.checksumChecked();
  return { ...streamedPutHeaders(declared), ...(checked ? checksumHeader(declared.sha256) : {}) };
}

/**
 * One streamed request, sent once under an idle timeout, its body guarded to `declared` (stream-body.ts); its small
 * answer read whole. A failure is classified by streamedPutFailure.
 */
export async function sendGuarded(
  deps: StreamedSendDeps,
  request: StreamedRequest,
  body: ReadableStream<Uint8Array>,
  declared: Readonly<StreamPutOptions>,
) {
  const { label } = request;
  const idle = idleAbort(deps.timeoutMs);
  const guarded = guardedBody(body, declared, label, () => idle.touch());
  // Signed without the body: its SHA-256 is stated in the headers.
  const parts = { method: 'PUT', headers: request.headers, body: undefined, signal: idle.signal };
  const sentAt = performance.now();
  const control = { signal: idle.signal, sent: { bytes: 0 }, received: { bytes: 0 } };
  const counted = (status: number | null): SentRequest => {
    const up = deps.countsSent ? control.sent.bytes : guarded.taken();
    return { status, ms: performance.now() - sentAt, up, down: control.received.bytes };
  };
  try {
    const answer = await deps.transport(await request.sign(parts), guarded.stream, control);
    recordStreamed(deps, request, counted(answer.status));
    if (!guarded.complete()) await guarded.abandon(); // answered before the whole body was read
    return { answer, guarded };
  } catch (error) {
    recordStreamed(deps, request, counted(null));
    await guarded.abandon(error);
    const timedOut = asErrorLike(error)?.name === 'TimeoutError' || idle.signal.aborted;
    throw streamedPutFailure(guarded, label, timedOut ? `idle for ${deps.timeoutMs} ms` : describeError(error), error);
  } finally {
    idle.stop();
  }
}

// The object PUT, counted as a create-only PUT.
async function send(deps: StreamedPutDeps, key: string, body: ReadableStream<Uint8Array>, options: StreamPutOptions) {
  const declared = declarationOf(options); // checked before the timer starts
  const headers = await headersFor(deps, declared);
  const sign = (parts: RequestParts) => deps.sign(key, parts);
  const request = { key, label: `putStreamCreateOnly ${key}`, op: 'putCreateOnly', headers, sign };
  return sendGuarded(deps, request, body, declared);
}

// A 200 for a body the store had not received whole: it did not hold the write to its Content-Length.
function createdTooEarly(deps: StreamedPutDeps, key: string): StoreError {
  deps.invalidate();
  const message = `putStreamCreateOnly ${key}: the store answered 200 before it received the whole body`;
  return new StoreError('unsupported', message, { status: 200 });
}

/** The S3 store's putStreamCreateOnly: 200 for the whole body is created, 412 exists; any other answer throws. */
export function streamedPut(deps: StreamedPutDeps) {
  return async (key: string, body: ReadableStream<Uint8Array>, options: StreamPutOptions) => {
    const { answer, guarded } = await send(deps, key, body, options);
    const wholeBodySent = guarded.complete() && answer.bodyWritten !== false;
    if (answer.status === 200 && !wholeBodySent) throw createdTooEarly(deps, key);
    if (answer.status === 200) return { status: 'created', token: deps.tokenOf(answer, key) } as PutCreateOnlyResult;
    if (answer.status === 412) return { status: 'exists' } as PutCreateOnlyResult;
    throw deps.unexpected(answer, key, guarded.complete());
  };
}

/** The adapter's throttling settings (s3.ts). */
interface ThrottlePolicy {
  throttleRetries: number;
  throttleDelayMs: number;
  metrics: StoreMetrics | null;
}

// The adapter's throttling policy for a caller that sends a streamed write again (Store throttleDelay).
export function throttleDelayOf(policy: ThrottlePolicy) {
  return (attempt: number): number | null => {
    if (attempt >= policy.throttleRetries) return null;
    const delay = policy.throttleDelayMs * 2 ** attempt * (1 + Math.random());
    recordBackoff(delay, policy.metrics);
    return delay;
  };
}
