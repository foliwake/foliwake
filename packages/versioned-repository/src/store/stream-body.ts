// The body of a streamed create-only write (types.ts putStreamCreateOnly), as every store reads it.
//
// The caller's stream is pulled with backpressure; each piece is copied (a producer may reuse its buffer), then
// counted and hashed, and the copy is what passes on. Its last chunk is held back until the caller's stream has
// ended with exactly the declared size and SHA-256 (a cancelled stream never counts as ended), so a store never
// receives a complete body that is shorter, longer or other than declared: the stream fails instead, and a store
// that makes an object visible only after the whole body arrived (all of them: file-layer §6.2) stores nothing.
// The declaration is copied once: what the caller does with its options object later changes nothing. The body is
// `complete` only once its reader has taken the last piece and asked for more.
import { createHash } from 'node:crypto';

import { StoreError } from './errors.js';
import type { StreamPutOptions } from './types.js';

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** A guarded body: the stream a store reads, and what it has passed on. */
export interface GuardedBody {
  readonly stream: ReadableStream<Uint8Array>;
  /** The declaration the body is held to, copied when the write began. */
  readonly declared: Readonly<StreamPutOptions>;
  /** True once the reader has taken the whole body, with the declared size and SHA-256, and asked for more. */
  complete(): boolean;
  /** How many bytes the reader has taken so far. */
  taken(): number;
  /** Why the body failed (its size, its SHA-256, or the caller's stream broke), once it did; null otherwise. */
  failure(): StoreError | null;
  /** Cancels the caller's stream (an `exists` answer, or a failed write); never throws. */
  abandon(reason?: unknown): Promise<void>;
}

/** Throws a TypeError unless `options` declare a size and a SHA-256 a body can be held to. */
export function checkStreamPutOptions({ bytes, sha256 }: StreamPutOptions): void {
  const isByteCount = Number.isSafeInteger(bytes) && bytes >= 0;
  if (!isByteCount) throw new TypeError(`putStreamCreateOnly: bytes must be a byte count, got ${String(bytes)}`);
  const isHex = typeof sha256 === 'string' && SHA256_HEX.test(sha256);
  if (!isHex) throw new TypeError('putStreamCreateOnly: sha256 must be 64 lowercase hex digits');
}

/** The declaration of a write, checked and copied (the caller may change its options object while it runs). */
export function declarationOf(options: StreamPutOptions): Readonly<StreamPutOptions> {
  checkStreamPutOptions(options);
  const { bytes, sha256, contentType } = options;
  return Object.freeze(contentType === undefined ? { bytes, sha256 } : { bytes, sha256, contentType });
}

/** Cancels a stream nobody will read; a stream already locked or failed is left as it is. */
export async function cancelQuietly(body: ReadableStream<Uint8Array>, reason?: unknown): Promise<void> {
  try {
    if (!body.locked) await body.cancel(reason);
  } catch {
    // Already failed or cancelled: nothing left to release.
  }
}

/** Accounting of one guarded body: what was seen and hashed, and the chunk held back. */
class BodyCheck {
  private readonly hash = createHash('sha256');
  private seen = 0;
  passed = 0;
  taken = 0;
  held: Uint8Array | null = null;
  ended = false;
  done = false;
  abandoned = false;
  refused: StoreError | null = null;

  constructor(
    private readonly label: string,
    private readonly declared: StreamPutOptions,
  ) {}

  /** Counts and hashes one chunk; true when it is the last one the declared size allows. */
  take(chunk: Uint8Array): boolean {
    this.seen += chunk.byteLength;
    if (this.seen > this.declared.bytes) throw this.refuse(`is longer than the declared ${this.declared.bytes} bytes`);
    this.hash.update(chunk);
    return this.seen === this.declared.bytes;
  }

  /** The caller's stream failed while it was read: the write fails with it, as a StoreError. */
  broke(error: unknown): StoreError {
    if (error instanceof StoreError) return error;
    const why = error instanceof Error ? error.message : String(error);
    this.refused = new StoreError(
      'unavailable',
      `${this.label}: reading the body failed (${why}); nothing was stored`,
      { cause: error },
    );
    return this.refused;
  }

  /** The end of the caller's stream: the size and the SHA-256 must be the declared ones. */
  finish(): void {
    if (this.abandoned) throw this.refuse('was cancelled before it ended');
    const { bytes } = this.declared;
    if (this.seen !== bytes) throw this.refuse(`ended after ${this.seen} of the declared ${bytes} bytes`);
    if (this.hash.digest('hex') !== this.declared.sha256) throw this.refuse('does not have the declared SHA-256');
  }

  private refuse(why: string): StoreError {
    this.refused = new StoreError('unavailable', `${this.label}: the body ${why}; nothing was stored`);
    return this.refused;
  }
}

/**
 * `body` held to `options` (see the header). `label` names the write in errors; `onProgress` runs whenever bytes
 * pass on (an idle timeout restarts on it).
 */
export function guardedBody(
  body: ReadableStream<Uint8Array>,
  options: StreamPutOptions,
  label: string,
  onProgress: () => void = () => {},
): GuardedBody {
  const declared = declarationOf(options);
  const reader = body.getReader();
  const check = new BodyCheck(label, declared);
  const fail = async (error: unknown): Promise<never> => {
    const failure = check.broke(error);
    await reader.cancel(failure).catch(() => {});
    throw failure;
  };
  const stream = new ReadableStream<Uint8Array>({
    pull: (controller) => pullBody(reader, check, controller, onProgress).catch(fail),
    cancel: (reason) => {
      check.abandoned = true;
      return reader.cancel(reason);
    },
  });
  const abandon = (reason?: unknown) => {
    check.abandoned = true;
    return reader.cancel(reason).catch(() => {});
  };
  return {
    stream,
    declared,
    complete: () => check.done,
    taken: () => check.taken,
    failure: () => check.refused,
    abandon,
  };
}

// One pull of the reader: everything passed on before it was taken (a stream pulls when its queue is empty).
async function pullBody(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  check: BodyCheck,
  controller: ReadableStreamDefaultController<Uint8Array>,
  onProgress: () => void,
): Promise<void> {
  check.taken = check.passed;
  if (check.ended) return deliverEnd(check, controller, onProgress);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return endOfSource(check, controller, onProgress);
    if (value.byteLength === 0) continue;
    const piece = new Uint8Array(value); // a copy owned here: what is hashed is exactly what passes on
    if (!check.take(piece)) {
      passOn(check, controller, piece);
      onProgress();
      return;
    }
    check.held = piece; // the last chunk: passed on only once the caller's stream is proven to end here
  }
}

function passOn(check: BodyCheck, controller: ReadableStreamDefaultController<Uint8Array>, piece: Uint8Array) {
  check.passed += piece.byteLength;
  controller.enqueue(piece);
}

// The caller's stream ended: held to the declaration, then the last chunk passes on; the end follows on the next pull.
function endOfSource(
  check: BodyCheck,
  controller: ReadableStreamDefaultController<Uint8Array>,
  onProgress: () => void,
): void {
  check.finish();
  check.ended = true;
  const last = check.held;
  check.held = null;
  if (last === null) return deliverEnd(check, controller, onProgress); // an empty body
  passOn(check, controller, last);
  onProgress();
}

// The reader took the last chunk and asked for more: the whole body was taken.
function deliverEnd(
  check: BodyCheck,
  controller: ReadableStreamDefaultController<Uint8Array>,
  onProgress: () => void,
): void {
  check.taken = check.passed;
  check.done = true;
  onProgress();
  controller.close();
}

/** The whole guarded body in memory (the memory store, and bodies no larger than one stored chunk). */
export async function readGuarded(guarded: GuardedBody): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of guarded.stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}
