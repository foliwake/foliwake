// The body of a bounded read through a stream (bounded-read.ts): exactly the bytes the store declared, counted
// as they arrive, and a deadline over the whole read. A stream that holds more or fewer bytes than declared is
// StoreError('integrity'); a failure while it arrives (a reset connection) is StoreError('unavailable'); a read
// past its deadline is StoreError('unavailable'), and its stream is cancelled, also one that opens late. No
// cancellation is waited for: a stream whose cancel never ends must not hold the read.
import { StoreError } from './errors.js';
import type { StreamResult } from './types.js';

export type OpenedStream = Extract<StreamResult, { status: 'ok' }>;

export const deadlinePassed = (key: string): StoreError =>
  new StoreError('unavailable', `read ${key}: the read's deadline passed`);

/** A failure while the body arrives may pass; a StoreError of the store itself is kept as it is. */
export const passing = (key: string, cause: unknown): StoreError =>
  cause instanceof StoreError ? cause : new StoreError('unavailable', `read ${key}: the body failed`, { cause });

/** Cancels a stream nobody will read; a failure to cancel is no failure of the read. */
export const dropStream = (opened: OpenedStream): void => void opened.stream.cancel().catch(() => {});

/**
 * The stream `opening` gives, unless `signal` ends first: then the read fails, and a stream that still opens
 * is cancelled unread.
 */
export function openedBefore(key: string, opening: Promise<StreamResult>, signal?: AbortSignal) {
  if (!signal) return opening;
  if (signal.aborted) return Promise.reject(lateOpening(key, opening));
  return new Promise<StreamResult>((resolve, reject) => {
    const onAbort = () => reject(lateOpening(key, opening));
    signal.addEventListener('abort', onAbort, { once: true });
    const forget = () => signal.removeEventListener('abort', onAbort);
    opening.finally(forget).then(resolve, reject);
  });
}

/** The deadline passed before the stream opened: it is cancelled when it does. */
function lateOpening(key: string, opening: Promise<StreamResult>): StoreError {
  const dropOpened = (opened: StreamResult) => {
    if (opened.status === 'ok') dropStream(opened);
  };
  opening.then(dropOpened, () => {});
  return deadlinePassed(key);
}

/** Exactly the bytes the stream declared; more or fewer is a damaged object. */
export async function bodyOf(key: string, opened: OpenedStream, signal?: AbortSignal): Promise<Buffer> {
  const body = await bytesUpTo(key, opened.stream, opened.size, signal);
  if (body === null) throw miscounted(key, `more than the ${opened.size} bytes`);
  if (body.byteLength !== opened.size) throw miscounted(key, `${body.byteLength} of the ${opened.size} bytes`);
  return body;
}

const miscounted = (key: string, what: string): StoreError =>
  new StoreError('integrity', `read ${key}: the store sent ${what} it declared`);

/** The stream's bytes, or null (the stream cancelled) as soon as it holds more than `limit`. */
async function bytesUpTo(key: string, stream: ReadableStream<Uint8Array>, limit: number, signal?: AbortSignal) {
  const reader = stream.getReader();
  const stop = () => void reader.cancel().catch(() => {});
  if (signal?.aborted) stop();
  signal?.addEventListener('abort', stop, { once: true });
  let body: Buffer | null;
  try {
    body = await collect(reader, limit);
  } catch (error) {
    throw signal?.aborted ? deadlinePassed(key) : passing(key, error);
  } finally {
    signal?.removeEventListener('abort', stop);
  }
  if (signal?.aborted) throw deadlinePassed(key);
  return body;
}

async function collect(reader: ReadableStreamDefaultReader<Uint8Array>, limit: number): Promise<Buffer | null> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks, length);
    length += value.byteLength;
    if (length > limit) {
      reader.cancel().catch(() => {}); // not awaited: a cancellation that never ends must not hold the read
      return null;
    }
    chunks.push(value);
  }
}
