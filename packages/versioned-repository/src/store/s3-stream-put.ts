// The streamed create-only PUT of an S3 store (s3.ts putStreamCreateOnly; streaming put contract, file-layer §6.2).
//
// One PutObject with Content-Length, If-None-Match: * and the body's SHA-256 twice: as its signed payload hash
// (X-Amz-Content-Sha256) and as its checksum (x-amz-checksum-sha256), so a store that checks either refuses other
// bytes itself. SeaweedFS 4.48 checks the checksum and not the payload hash (test/store/s3-stream-put.test.js);
// AWS S3, R2 and MinIO are [unconfirmed] here (test/store/r2.test.js runs the same contract suite). Whatever the
// store checks, the body is the guarded stream of stream-body.ts: it fails, and no complete body ever arrives,
// when it is not what was declared. A request is never retried here (a stream is read once). Its timeout is an
// idle timeout: it restarts whenever body bytes pass on, and then covers the wait for the answer, because a large
// body takes far longer to send than any request should take to start.
import { performance } from 'node:perf_hooks';

import { count, storeRequest } from '../instrumentation.js';
import { StoreError } from './errors.js';
import { type StoreMetrics, recordLogical, recordPhysical } from './metrics.js';
import { asErrorLike, describeError } from './s3-errors.js';
import type { RequestParts } from './s3-signing.js';
import type { StreamTransport, StreamedAnswer } from './s3-stream-transport.js';
import { type GuardedBody, checkStreamPutOptions, guardedBody } from './stream-body.js';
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
    'x-amz-checksum-sha256': Buffer.from(sha256, 'hex').toString('base64'),
  };
}

/**
 * The StoreError of a PUT whose request failed: the body's own failure (nothing was stored); 'unavailable' while
 * the body was not complete (a store keeps no object of a partial Content-Length body); otherwise 'ambiguous'.
 */
export function streamedPutFailure(guarded: GuardedBody, label: string, how: string, cause: unknown): StoreError {
  const failure = guarded.failure();
  if (failure) return failure;
  if (!guarded.complete()) {
    return new StoreError(
      'unavailable',
      `${label}: failed before the whole body was sent (${how}); nothing was stored`,
      { cause },
    );
  }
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
}

// Counted as a create-only PUT in the metrics and timings (one physical and one logical request).
function recordStreamedPut(
  deps: StreamedPutDeps,
  key: string,
  sent: { status: number | null; ms: number; up: number },
) {
  const { status, ms, up } = sent;
  recordPhysical({ op: 'putCreateOnly', key, status, ms, up, down: 0 }, deps.metrics);
  recordLogical({ op: 'putCreateOnly', key, ms, attempts: 1 }, deps.metrics);
  storeRequest('putcreateonly', ms, status, 0);
  count('store.requests');
  count('store.requests.putcreateonly');
  count('store.bytes.up', up);
}

// The PUT, sent once under an idle timeout; its small answer read whole.
async function send(deps: StreamedPutDeps, key: string, body: ReadableStream<Uint8Array>, options: StreamPutOptions) {
  const label = `putStreamCreateOnly ${key}`;
  checkStreamPutOptions(options); // before the timer starts
  const idle = idleAbort(deps.timeoutMs);
  const guarded = guardedBody(body, options, label, () => idle.touch());
  // Signed without the body: its SHA-256 is stated in the headers.
  const parts = { method: 'PUT', headers: streamedPutHeaders(options), body: undefined, signal: idle.signal };
  const sentAt = performance.now();
  try {
    const answer = await deps.transport(await deps.sign(key, parts), guarded.stream, idle.signal);
    const up = guarded.complete() ? options.bytes : 0;
    recordStreamedPut(deps, key, { status: answer.status, ms: performance.now() - sentAt, up });
    if (!guarded.complete()) await guarded.abandon(); // answered before the whole body was read (412)
    return { answer, guarded };
  } catch (error) {
    recordStreamedPut(deps, key, { status: null, ms: performance.now() - sentAt, up: 0 });
    await guarded.abandon(error);
    const timedOut = asErrorLike(error)?.name === 'TimeoutError' || idle.signal.aborted;
    throw streamedPutFailure(guarded, label, timedOut ? `idle for ${deps.timeoutMs} ms` : describeError(error), error);
  } finally {
    idle.stop();
  }
}

/** The S3 store's putStreamCreateOnly: 200 is created, 412 exists; any other answer throws. */
export function streamedPut(deps: StreamedPutDeps) {
  return async (
    key: string,
    body: ReadableStream<Uint8Array>,
    options: StreamPutOptions,
  ): Promise<PutCreateOnlyResult> => {
    const { answer, guarded } = await send(deps, key, body, options);
    if (answer.status === 200) return { status: 'created', token: deps.tokenOf(answer, key) };
    if (answer.status === 412) return { status: 'exists' };
    throw deps.unexpected(answer, key, guarded.complete());
  };
}
