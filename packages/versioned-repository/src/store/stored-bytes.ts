// Checking that an immutable key holds exactly the expected bytes, without transferring them when
// the store can prove it (code-deploy speed work, 2026-11-12).
//
// The proof without bytes: S3-compatible stores (AWS S3 for single-part uploads without SSE-KMS,
// Cloudflare R2, SeaweedFS, MinIO) answer the MD5 of an object's bytes as its ETag. A conditional
// GET with If-None-Match: "<MD5 of the expected bytes>" is answered 304 Not Modified, without a
// body, exactly when the stored object's ETag is that MD5, i.e. when it holds the expected bytes.
// Any other answer (200 with the bytes, a store whose ETags are not MD5s, a store without
// conditional reads) falls back to what was done before: read the bytes and compare their SHA-256.
// So the fallback is never weaker than before, and a 304 is a server-side content check, not a
// mere existence check (HEAD would be). What it trusts beyond the SHA-256 comparison: that the
// store's ETag names its bytes, and MD5 — someone able to write to the bucket could plant an MD5
// collision of an object they know; such a writer can already replace refs.
//
// The MD5 of bytes this process saw is remembered by their SHA-256 (rememberContentEtag): a fact
// about bytes, never about a store, so it can never be stale. Every check still asks the store.
import { createHash } from 'node:crypto';

import { type Digest, digestBytes } from '../canonical.js';
import { count } from '../instrumentation.js';
import { reportStoreIntegrityFailure } from './integrity-events.js';
import { piecesOf } from './stream-pieces.js';
import type { Store, StoreToken } from './types.js';

/** The ETag an S3-compatible store gives `bytes` uploaded in one part: their MD5 as a quoted hex string. Null where MD5 is unavailable (FIPS). */
export function contentEtag(bytes: Uint8Array): StoreToken | null {
  try {
    return `"${createHash('md5').update(bytes).digest('hex')}"`;
  } catch {
    return null;
  }
}

// SHA-256 digest → MD5 ETag of the same bytes (process-wide, bounded; oldest entries leave first).
const MAX_REMEMBERED = 200_000;
const etags = new Map<string, StoreToken>();

/** Remembers the content ETag of `bytes`, whose digest is `digest`; returns it. */
export function rememberContentEtag(digest: Digest | string, bytes: Uint8Array): StoreToken | null {
  const known = etags.get(digest);
  if (known) return known;
  const etag = contentEtag(bytes);
  if (etag === null) return null;
  if (etags.size >= MAX_REMEMBERED) etags.delete(etags.keys().next().value as string);
  etags.set(digest, etag);
  return etag;
}

/** The content ETag of the bytes with SHA-256 `digest`, when this process has seen them. */
export function knownContentEtag(digest: Digest | string | null): StoreToken | null {
  return digest === null ? null : (etags.get(digest) ?? null);
}

/** Tests only. */
export function forgetContentEtags(): void {
  etags.clear();
}

/** What a check found, and how many bytes it read (0 when the store answered without them). */
export interface StoredBytes {
  status: 'same' | 'missing' | 'different';
  read: number;
}

/**
 * Whether `key` holds the bytes whose SHA-256 is `digest` (`same`, `missing` or `different`).
 * With `etag` (their content ETag) and a store that reads conditionally, a match costs one request
 * and no body; otherwise the bytes are read and their SHA-256 compared. A read body teaches this
 * process its content ETag.
 */
export async function checkStoredBytes(
  store: Pick<Store, 'get' | 'getIfNoneMatch'>,
  key: string,
  digest: Digest | string,
  etag: StoreToken | null = knownContentEtag(digest),
): Promise<StoredBytes> {
  if (etag !== null && typeof store.getIfNoneMatch === 'function') {
    const answer = await store.getIfNoneMatch(key, etag);
    if (answer.status === 'not_modified') {
      count('store.verified-without-bytes');
      return { status: 'same', read: 0 };
    }
    if (answer.status === 'missing') return { status: 'missing', read: 0 };
    return compare(store, digest, answer.body);
  }
  const answer = await store.get(key);
  if (answer.status !== 'ok') return { status: 'missing', read: 0 };
  return compare(store, digest, answer.body);
}

// Other bytes than the address names are an integrity failure of the store (integrity-events.ts).
function compare(store: Pick<Store, 'get'>, digest: Digest | string, body: Buffer): StoredBytes {
  if (digestBytes(body) !== digest) {
    reportStoreIntegrityFailure(store);
    return { status: 'different', read: body.byteLength };
  }
  rememberContentEtag(digest, body);
  return { status: 'same', read: body.byteLength };
}

/** The digest (`sha256:<hex>`) of a stream's bytes and how many there were, hashed as they arrive. */
async function hashStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<{ digest: string; read: number }> {
  const hash = createHash('sha256');
  let read = 0;
  for await (const chunk of piecesOf(stream, signal)) {
    hash.update(chunk);
    read += chunk.byteLength;
  }
  return { digest: `sha256:${hash.digest('hex')}`, read };
}

/** Up to this size a stored object may be checked by a conditional read, whose 200 holds the object whole. */
export const CONDITIONAL_CHECK_MAX_BYTES = 8 * 1024 * 1024;

type StreamingReads = Pick<Store, 'get' | 'getIfNoneMatch' | 'getStream' | 'head'>;

// Whether a known content ETag may answer for `key`: the store reads conditionally and the object is small enough
// that a 200 (an ETag that is not the MD5, e.g. AWS with SSE-KMS) costs no large allocation. Null: it is missing.
async function mayAskEtag(store: StreamingReads, key: string, etag: StoreToken | null): Promise<boolean | null> {
  if (etag === null || typeof store.getIfNoneMatch !== 'function') return false;
  if (typeof store.head !== 'function') return false;
  const facts = await store.head(key);
  if (facts.status !== 'ok') return null;
  return facts.size <= CONDITIONAL_CHECK_MAX_BYTES;
}

/**
 * checkStoredBytes for objects that may be large (data files): where the store streams, the bytes are hashed as
 * they arrive, never held whole. A known content ETag is asked first only for an object of at most
 * CONDITIONAL_CHECK_MAX_BYTES (by `head`): a store answers a conditional read that does not match with the whole
 * object in memory (getIfNoneMatch). A store without getStream is checked by checkStoredBytes. `signal` ends the
 * streamed read when it aborts, and its reason is thrown.
 */
export async function checkStoredStream(
  store: StreamingReads,
  key: string,
  digest: Digest | string,
  etag: StoreToken | null = knownContentEtag(digest),
  { signal }: { signal?: AbortSignal | undefined } = {},
): Promise<StoredBytes> {
  if (typeof store.getStream !== 'function') return checkStoredBytes(store, key, digest, etag);
  const askEtag = await mayAskEtag(store, key, etag);
  if (askEtag === null) return { status: 'missing', read: 0 };
  if (askEtag) return checkStoredBytes(store, key, digest, etag);
  const opened = await store.getStream(key, signal ? { signal } : {});
  if (opened.status !== 'ok') return { status: 'missing', read: 0 };
  const { digest: found, read } = await hashStream(opened.stream, signal);
  if (found === digest) return { status: 'same', read };
  reportStoreIntegrityFailure(store);
  return { status: 'different', read };
}

/** Remembers the content ETag of the bytes with SHA-256 `digest`, computed by the caller (a file hashed in pieces). */
export function rememberEtagOf(digest: Digest | string, etag: StoreToken): void {
  if (etags.has(digest)) return;
  if (etags.size >= MAX_REMEMBERED) etags.delete(etags.keys().next().value as string);
  etags.set(digest, etag);
}
