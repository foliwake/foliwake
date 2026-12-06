// Reads that never hold more than they were allowed: a body is loaded only when it has at most `maxBytes`;
// a larger object answers its size and nothing else, so the caller can reserve more and read again. A size
// asked beforehand cannot promise this (the object may change before the read); the read itself is bounded.
//
// S3 and R2: a ranged GET of the first `maxBytes` bytes; `Content-Range` names the whole size. A service that
// ignores the range answers the whole object: its `Content-Length` is checked before the body is read, and the
// body is read no further than `maxBytes` in any case. A local bucket: the length is checked in the same SQL query.
import { readLocalBounded } from '../../store/local-admin.js';
import { bucketAdmin, bucketClient } from '../../store/bucket-admin.js';
import { StoreError } from '../../store/errors.js';
import { openStore } from '../../store/open.js';
import { createS3Store, type S3StoreOptions } from '../../store/s3.js';
import type { Store, StoreToken } from '../../store/types.js';
import { fileBucketRoot, isFileEndpoint } from '../../sites/storage-config.js';
import type { Place } from './records.js';

export type BoundedRead =
  | { status: 'ok'; body: Buffer; token: StoreToken; contentType: string | null }
  | { status: 'missing' }
  | { status: 'larger'; size: number };

/** A store that can also read an object only when it is small enough. */
export interface BoundedStore extends Store {
  readWithin(key: string, maxBytes: number): Promise<BoundedRead>;
}

/** The place a site's store configuration names: bounded reads, the store port, the bucket admin. */
export function placeOf(config: S3StoreOptions): Place {
  const admin = bucketAdmin(config);
  if (isFileEndpoint(config.endpoint)) {
    const root = fileBucketRoot(config.endpoint, config.bucket);
    const store = openStore(config);
    return { store: { ...store, readWithin: async (key, max) => readLocalBounded(root, key, max) }, admin };
  }
  const store = createS3Store(config);
  return { store: { ...store, readWithin: (key, max) => readS3Within(config, key, max) }, admin };
}

const totalOf = (contentRange: string | null): number | null => {
  const total = /\/(\d+)$/.exec(contentRange ?? '');
  return total ? Number(total[1]) : null;
};

const objectUrl = (base: string, key: string): string => `${base}/${key.split('/').map(encodeURIComponent).join('/')}`;

/**
 * A GET of the first `maxBytes` bytes (the whole object when `maxBytes` is 0: no range can ask for none).
 * Signed here, not through the store's `getStream`: the Range header must be signed, and no Accept-Encoding may
 * be set, because fetch adds `Accept-Encoding: identity` to every ranged request and a header set beside it
 * would no longer match its signature (SeaweedFS refuses that request). A ranged answer is never compressed, so
 * its ETag is the object's strong one; the body of either answer is read no further than `maxBytes`.
 */
async function boundedGet(config: S3StoreOptions, key: string, maxBytes: number, ranged: boolean) {
  const { client, base } = bucketClient(config);
  const headers: Record<string, string> = ranged ? { Range: `bytes=0-${maxBytes - 1}` } : {};
  const signal = AbortSignal.timeout(config.timeoutMs ?? RANGED_TIMEOUT_MS);
  const init = { method: 'GET', headers, signal, aws: { allHeaders: true } };
  try {
    return await (config.fetch ?? globalThis.fetch)(await client.sign(objectUrl(base, key), init));
  } catch (error) {
    throw unavailable(key, error);
  }
}

const RANGED_TIMEOUT_MS = 30_000;

/** A transport failure (refused, reset, timed out), before or while the body arrives: it may pass. */
const unavailable = (key: string, cause: unknown): StoreError =>
  new StoreError('unavailable', `get ${key}: the request failed`, { cause });

/**
 * The object if it has at most `maxBytes`. Every path is bounded: a range when bytes are allowed, the size
 * headers checked before the body, and the body read no further than `maxBytes`. An empty object answers a
 * range with 416; it (and an answer without an ETag) is read again without a range, under the same bound.
 */
async function readS3Within(
  config: S3StoreOptions,
  key: string,
  maxBytes: number,
  ranged = maxBytes > 0,
): Promise<BoundedRead> {
  const unranged = (): Promise<BoundedRead> => readS3Within(config, key, maxBytes, false);
  const response = await boundedGet(config, key, maxBytes, ranged);
  if (response.status === 416 && ranged) return cancelled(key, response, unranged);
  if (response.status !== 200 && response.status !== 206) return failed(response, key);
  const size = response.status === 206 ? totalOf(response.headers.get('content-range')) : sizeOf(response);
  if (size !== null && size > maxBytes) return cancelled(key, response, async () => larger(size));
  const body = await bodyWithin(key, response, maxBytes);
  if (body === null) return larger(Math.max(size ?? 0, maxBytes + 1));
  const token = response.headers.get('etag');
  if (token === null && ranged) return unranged();
  if (token === null) throw new StoreError('unsupported', `get ${key}: the service sent no ETag`);
  return { status: 'ok', body, token, contentType: response.headers.get('content-type') } satisfies BoundedRead;
}

const sizeOf = (response: Response): number | null => {
  const length = response.headers.get('content-length');
  return length === null ? null : Number(length);
};

const larger = (size: number): BoundedRead => ({ status: 'larger', size });

async function cancelled<T>(key: string, response: Response, then: () => Promise<T>): Promise<T> {
  try {
    await response.body?.cancel();
  } catch (error) {
    throw unavailable(key, error);
  }
  return then();
}

/** The body, or null when it holds more than `maxBytes`; a failure while it arrives is a passing one. */
async function bodyWithin(key: string, response: Response, maxBytes: number): Promise<Buffer | null> {
  if (!response.body) return Buffer.alloc(0);
  try {
    return await readAtMost(response.body, maxBytes);
  } catch (error) {
    throw unavailable(key, error);
  }
}

/** Missing object: missing. A missing bucket, a refused or failing service: an error (429 and 5xx may pass). */
async function failed(response: Response, key: string): Promise<BoundedRead> {
  const text = await response.text().catch((error: unknown) => {
    throw unavailable(key, error);
  });
  const message = `get ${key}: HTTP ${response.status}`;
  if (response.status === 404 && !text.includes('<Code>NoSuchBucket</Code>')) return { status: 'missing' };
  if (response.status === 404) throw new StoreError('missing_bucket', message, { status: 404 });
  const passing = response.status === 429 || response.status >= 500;
  if (passing) throw new StoreError('unavailable', message, { status: response.status });
  throw new Error(message);
}

/** The stream's bytes, or null (the stream cancelled) as soon as it holds more than `maxBytes`. */
async function readAtMost(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Buffer | null> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks, length);
    length += value.length;
    if (length > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}
