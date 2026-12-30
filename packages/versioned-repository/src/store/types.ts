// The store interface (releases contract
// §2, §9): three operations whose ordinary outcomes are values, not errors.
// Failures that are not ordinary outcomes throw StoreError (./errors.ts).

/** Opaque version token: the ETag exactly as the store sent it. */
export type StoreToken = string;

export type GetResult =
  { status: 'ok'; body: Buffer; token: StoreToken; contentType: string | null } | { status: 'missing' };

/** An object's facts, without its bytes. */
export type HeadResult = { status: 'ok'; size: number; contentType: string | null } | { status: 'missing' };

/** An object's bytes as they arrive. `size`: what the stream holds, which is the range's size for a range. */
export type StreamResult =
  | {
      status: 'ok';
      stream: ReadableStream<Uint8Array>;
      size: number;
      token: StoreToken | null;
      contentRange: string | null;
      contentType: string | null;
    }
  | { status: 'missing' }
  | { status: 'unsatisfiable'; totalSize: number | null; totalFrom: TotalSource };

/**
 * Where the total of an unsatisfiable range comes from: `refusal`, the answer that refused the range named it itself;
 * `metadata`, the store was asked for it apart (a HEAD after an S3 `416` without a total), so nothing says that the
 * object's bytes have that size; null, no total is known.
 */
export type TotalSource = 'refusal' | 'metadata' | null;

export type PutCreateOnlyResult = { status: 'created'; token: StoreToken } | { status: 'exists' };

export type PutIfMatchResult =
  { status: 'ok'; token: StoreToken } | { status: 'precondition_failed' } | { status: 'missing' };

/**
 * What a streamed create-only write declares of its body (file-layer §6.2, streaming put contract): its exact
 * size, the SHA-256 the caller computed of it (lowercase hex), and the content type to store.
 */
export interface StreamPutOptions {
  bytes: number;
  sha256: string;
  contentType?: string;
  /**
   * Told by a store that writes to a disk of this computer: so many more bytes of the body are written there, each once
   * its write is done. A write tried again tells its bytes again. Any other store tells nothing.
   */
  onWritten?: (bytes: number) => void;
  /**
   * The body's MD5 (base64), sent with a part as Content-MD5: S3 takes no write into a bucket that locks each new
   * object (Object Lock) without a checksum header. Other stores and writes ignore it.
   */
  contentMd5?: string;
}

/** One stored part of a multipart upload: its number (from 1) and the token (ETag) the store answered for it. */
export interface StoredPart {
  partNumber: number;
  token: StoreToken;
}

/**
 * Multipart writes (file-layer §6.2, slice 4c), all four or none. A part is written from a stream held to its
 * declared size and SHA-256 (as putStreamCreateOnly holds a body); writing a part number again replaces it. Nothing
 * is visible under `key` until completeMultipartCreateOnly, which joins exactly the named parts in order and only
 * when the key is absent: an existing key answers `exists` and the caller aborts the upload. The completion never joins
 * bytes other than those the named tokens name: a part replaced since its token was taken fails it (StoreError
 * 'unavailable', nothing stored; S3, memory) or is joined as the token names it (SeaweedFS 4.48 keeps both). Abort
 * drops the parts; an upload already completed or aborted is no error.
 */
export interface MultipartStore {
  createMultipart(key: string, options?: { contentType?: string }): Promise<{ uploadId: string }>;
  putPart(
    key: string,
    uploadId: string,
    partNumber: number,
    body: ReadableStream<Uint8Array>,
    options: StreamPutOptions,
  ): Promise<{ token: StoreToken }>;
  completeMultipartCreateOnly(
    key: string,
    uploadId: string,
    parts: readonly StoredPart[],
  ): Promise<PutCreateOnlyResult>;
  abortMultipart(key: string, uploadId: string): Promise<void>;
  /**
   * Whether completeMultipartCreateOnly really is create-only on this store (a store that ignores the condition
   * replaces an existing key): decided once per store, by a probe where needed. A caller that gets false does not
   * use multipart writes.
   */
  multipartCreateOnly(): Promise<boolean>;
}

/** Whether a store has the multipart members (all four). */
export function hasMultipart(store: Store): store is Store & MultipartStore {
  const parts = store as Partial<MultipartStore>;
  return (
    typeof parts.createMultipart === 'function' &&
    typeof parts.putPart === 'function' &&
    typeof parts.completeMultipartCreateOnly === 'function' &&
    typeof parts.abortMultipart === 'function' &&
    typeof parts.multipartCreateOnly === 'function'
  );
}

/**
 * A bounded read's answer (bounded-read.ts): the bytes, `missing`, or `too_large` with the object's size when it
 * has more bytes than the read allowed (none of them were materialized).
 */
export type BoundedReadResult =
  | { status: 'ok'; body: Buffer; token: StoreToken | null; contentType: string | null }
  | { status: 'missing' }
  | { status: 'too_large'; size: number };

/**
 * What a bounded read takes beside its key and ceiling. `signal` ends the read, its body included, when it
 * aborts: StoreError('unavailable'). `admit(size)` is called once, synchronously, when the object's declared size
 * is known and within the ceiling, before any byte of its body is materialized; false ends the read as
 * `too_large` with that size and nothing read. A missing or oversize object is answered without it.
 */
export interface BoundedReadOptions {
  signal?: AbortSignal;
  admit?(size: number): boolean;
}

/** A conditional read's answer: what get() answers, or `not_modified` (the stored ETag is the one asked about; no bytes were sent). */
export type ConditionalGetResult = GetResult | { status: 'not_modified' };

/**
 * What a call of get, putCreateOnly or putIfMatch takes beside its arguments. `signal` is the caller's deadline: a
 * store that takes it starts no attempt after it aborts (StoreError 'unavailable': nothing was sent), and ends the
 * attempt in flight, its response body included (a write ended so is 'ambiguous': it may still be applied). A store
 * that does not take it answers as it would without it.
 */
export interface StoreCallOptions {
  signal?: AbortSignal;
  /** A write to S3 states its Content-MD5 (see StreamPutOptions `contentMd5`). */
  withMd5?: boolean;
}

export interface Store {
  readonly kind: string;
  get(key: string, options?: StoreCallOptions): Promise<GetResult>;
  /**
   * Optional conditional read (If-None-Match: `etag`, a strong tag): `not_modified` without the
   * bytes when the stored object's ETag is `etag`, otherwise what get() answers. A caller treats a
   * store without it as "no shortcut" and reads with get().
   */
  getIfNoneMatch?(key: string, etag: StoreToken): Promise<ConditionalGetResult>;
  /**
   * Optional: an object's size and content type, without its bytes. A caller treats a store
   * without it as "no shortcut" and reads with get() or writes create-only as before.
   */
  head?(key: string): Promise<HeadResult>;
  /**
   * Optional: an object's bytes as a stream. `range`: one RFC 9110 `bytes=` range (byte-ranges.ts); a range
   * the store does not honour is ignored and the whole object streamed (`contentRange` null). `signal`: a
   * store that takes it ends the request, its body included, when it aborts (the S3 adapter does). A caller
   * treats a store without it as "no shortcut" and reads with get().
   */
  getStream?(key: string, options?: { range?: string; signal?: AbortSignal }): Promise<StreamResult>;
  /**
   * Optional: how many bytes of an object one getStream() of it holds in memory at once, told without reading them; 0
   * for an object that is not there. A store has it when that may be the whole object. Without it a stream holds a few
   * pieces only.
   */
  heldByStream?(key: string): Promise<number>;
  /**
   * Optional: the object only when it has at most `maxBytes`, refused by its size before its bytes are
   * materialized (a store whose other reads load an object whole before they know its size has it). Callers use
   * readBounded(store, …) of bounded-read.ts, which reads any other store through getStream. A store that wraps
   * another passes it on, its options included.
   */
  readBounded?(key: string, maxBytes: number, options?: BoundedReadOptions): Promise<BoundedReadResult>;
  /** Writes only when the key is absent (If-None-Match: *). */
  putCreateOnly(
    key: string,
    bytes: Uint8Array,
    contentType?: string,
    options?: StoreCallOptions,
  ): Promise<PutCreateOnlyResult>;
  /**
   * Optional: writes one object from a stream, only when the key is absent (streaming put contract, file-layer
   * §6.2). The store reads `body` with backpressure and never holds the whole of it; a body shorter or longer than
   * `bytes`, or whose SHA-256 is not `sha256`, fails the call (StoreError 'unavailable', nothing stored); the key
   * becomes visible only after the whole body is stored, and a refused, failed or cancelled body leaves none (an
   * 'ambiguous' failure may have stored it: writing again with a new stream answers `exists`); an existing
   * key answers `exists` and `body` is cancelled. Any other outcome throws, and the caller may call again with a
   * new stream. A caller treats a store without it as "no streaming": it writes the bytes with putCreateOnly.
   */
  putStreamCreateOnly?(
    key: string,
    body: ReadableStream<Uint8Array>,
    options: StreamPutOptions,
  ): Promise<PutCreateOnlyResult>;
  /**
   * Optional: how long a caller waits before it sends a throttled streamed write (StoreError status 429, not
   * applied) again with a new stream, by attempt (0 first); null: not again. The store's own throttling policy, which
   * it applies itself to writes of bytes. A store without it is not throttled.
   */
  throttleDelay?(attempt: number): number | null;
  /** Replaces the object only when its token is still `token` (If-Match). */
  putIfMatch(
    key: string,
    bytes: Uint8Array,
    token: StoreToken,
    contentType?: string,
    options?: StoreCallOptions,
  ): Promise<PutIfMatchResult>;
}
