// The S3 adapter's reads whose body it does not read itself (s3.ts head and getStream): one signed request,
// tried again after a throttled answer (429). The adapter's timeout covers the wait for the headers only,
// because a large object may take far longer to arrive than any request should take to start. A caller's
// signal covers the whole request instead: the waits between tries, the headers and the body, which the
// request's own signal ends when the caller's aborts.
import { performance } from 'node:perf_hooks';

import { StoreError } from './errors.js';
import { type StoreMetrics, recordBackoff, recordLogical, recordPhysical } from './metrics.js';
import { describeError } from './s3-errors.js';
import type { RequestParts } from './s3-signing.js';

/** What the reads use of their store. */
export interface HeaderReadContext {
  timeoutMs: number;
  throttleRetries: number;
  throttleDelayMs: number;
  metrics: StoreMetrics | null;
  objectUrl(key: string): string;
  sign(op: string, key: string, url: string, parts: RequestParts): Promise<Request>;
  fetch: typeof globalThis.fetch;
}

/** One read: its operation's name, key, method and headers, and the caller's signal, if any. */
export interface HeaderRead {
  op: string;
  key: string;
  method: string;
  headers: Record<string, string>;
  signal?: AbortSignal;
}

const ended = ({ op, key }: HeaderRead): StoreError =>
  new StoreError('unavailable', `${op} ${key}: the read was ended by its caller`);

/** The reads of a store: the answer to the last try, its body unread. */
export function headerReads(context: HeaderReadContext): (read: HeaderRead) => Promise<Response> {
  return async (read) => {
    const start = performance.now();
    let attempts = 0;
    try {
      for (let attempt = 0; ; attempt++) {
        attempts += 1;
        const response = await sendOnce(context, read);
        if (response.status !== 429 || attempt >= context.throttleRetries) return response;
        void response.body?.cancel().catch(() => {});
        await backOff(context, attempt, read);
      }
    } finally {
      recordLogical({ op: read.op, key: read.key, ms: performance.now() - start, attempts }, context.metrics);
    }
  };
}

/** The wait before the next try; a caller's signal ends it. */
function backOff(context: HeaderReadContext, attempt: number, read: HeaderRead): Promise<void> {
  const delay = context.throttleDelayMs * 2 ** attempt * (1 + Math.random());
  recordBackoff(delay, context.metrics);
  const { signal } = read;
  if (signal?.aborted) return Promise.reject(ended(read));
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(ended(read));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, delay);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

const timedOut = (ms: number) => new DOMException(`timed out after ${ms} ms`, 'TimeoutError');

/** One try. The request's signal: the adapter's timeout until the headers come, and the caller's throughout. */
async function sendOnce(context: HeaderReadContext, read: HeaderRead): Promise<Response> {
  const { op, key, method, headers } = read;
  // Called without an object before it: the Workers runtime refuses its own fetch as a method of another object.
  const { fetch: send } = context;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(timedOut(context.timeoutMs)), context.timeoutMs);
  const signal = read.signal ? AbortSignal.any([timeout.signal, read.signal]) : timeout.signal;
  const sentAt = performance.now();
  try {
    const request = await context.sign(op, key, context.objectUrl(key), { method, headers, body: undefined, signal });
    const response = await send(request);
    const down = Number(response.headers.get('content-length') ?? 0);
    const ms = performance.now() - sentAt;
    recordPhysical({ op, key, status: response.status, ms, up: 0, down }, context.metrics);
    return response;
  } catch (error) {
    if (error instanceof StoreError) throw error;
    recordPhysical({ op, key, status: null, ms: performance.now() - sentAt, up: 0, down: 0 }, context.metrics);
    const why = describeError(error);
    throw new StoreError('unavailable', `${op} ${key}: store unavailable (${why})`, { cause: error });
  } finally {
    clearTimeout(timer);
  }
}
