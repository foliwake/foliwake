// One object's transfer from the source store to the target store: read it whole, hash it (SHA-256), write
// it. A write-once object is written create-only: an object already at its key is left as it is (the check
// pass reads it back). A mutable object (a ref) is compared with the target's and replaced at its token
// when it differs, unless the target held it before the move (then only its own old copy's refs may be).
// A store that is unavailable, or a write whose outcome is unknown, is tried again.
import { createHash } from 'node:crypto';

import { StoreError } from '../../store/errors.js';
import type { S3Store } from '../../store/s3.js';
import type { BoundedRead, BoundedStore } from './bounded-read.js';
import { type Lease, NeedsBytes } from './pool.js';
import {
  type LedgerObject,
  MoveError,
  type Place,
  OBJECT_TOO_LARGE,
  TARGET_CONFLICT,
  TRANSFER_TRIES,
} from './records.js';

/** What was copied: the bytes' size and hash, and whether this move made the object in the target. */
export interface Transferred {
  size: number;
  sha256: string;
  wrote: boolean;
}

/** The source no longer has the object. */
export const SOURCE_MISSING = 'source-missing';

export interface TransferOptions {
  /** The largest object the target takes. */
  limit: number;
  /**
   * The target is this site's own old copy (a move back): its refs may be brought up to date. Otherwise a ref
   * the target held before the move that differs is a conflict. Write-once objects are never replaced.
   */
  ownPreviousCopy?: boolean;
  /** Runs right before a ref is written (its key and the SHA-256 of the body): a move back records it. */
  onRefWrite?(key: string, sha256: string): void;
  tries?: number;
  /** The wait before the second try; it doubles for each further try. */
  retryDelayMs?: number;
}

/** A conditional write lost against another write: read both sides again. */
class WriteRace extends Error {}

/** No share of the byte budget (a caller outside the pool). */
const UNBOUNDED: Lease = { reserved: Number.POSITIVE_INFINITY, ensure: () => undefined };

interface Transfer {
  from: Place;
  to: Place;
  object: LedgerObject;
  options: TransferOptions;
  lease: Lease;
}

export const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** The bytes a transfer of `object` holds: a ref is compared with the target's, so it holds two bodies. */
export const bytesHeldBy = (object: LedgerObject): number => (object.mutable ? 2 * object.size : object.size);

/**
 * An object's size without its bytes (null: no such object): the store's HEAD when it has one, else the first
 * entry of a bucket listing from the key (a key sorts before every other key it is a prefix of).
 */
export async function objectSize(place: Place, key: string): Promise<number | null> {
  const store = place.store as BoundedStore & Partial<Pick<S3Store, 'head'>>;
  if (store.head) {
    const head = await store.head(key);
    return head.status === 'ok' ? head.size : null;
  }
  for await (const page of place.admin.list({ prefix: key })) return page[0]?.key === key ? page[0].size : null;
  return null;
}

/**
 * Reads an object within what the lease leaves beside `alsoHeld` bytes: a larger object is not loaded, and
 * NeedsBytes asks for a share that holds it (the read is then made again). Only a body that fits is held.
 */
export async function readWithin(store: BoundedStore, key: string, lease: Lease, alsoHeld = 0, limit = Infinity) {
  const room = lease.reserved - alsoHeld;
  const got = Number.isFinite(room) ? await store.readWithin(key, Math.max(room, 0)) : await store.get(key);
  if (got.status === 'ok' && got.body.length > limit) throw tooLarge(limit);
  if (got.status !== 'larger') return got;
  if (got.size > limit) throw tooLarge(limit);
  throw new NeedsBytes(alsoHeld + got.size);
}

/** Copies one object; answers what was copied, or SOURCE_MISSING. */
export function transferObject(
  from: Place,
  to: Place,
  object: LedgerObject,
  options: TransferOptions,
  lease: Lease = UNBOUNDED,
): Promise<Transferred | typeof SOURCE_MISSING> {
  const copy = object.mutable ? copyMutable : copyWriteOnce;
  return withRetries(() => copy({ from, to, object, options, lease }), options);
}

/**
 * An object the target held before the move is never counted as written by it. Any other object at the key
 * was written by this move: the target held nothing else of the site when the move began.
 */
const wroteIt = (object: LedgerObject, created: boolean): boolean => created || !object.preexisting;

/** The source's bytes, read within the lease; `alsoHeld`: bytes of the target's body to be held beside them. */
async function readSource({ from, object, options, lease }: Transfer, alsoHeld = 0) {
  const got = await readWithin(from.store, object.key, lease, alsoHeld, options.limit);
  if (got.status === 'missing') return null;
  return { body: got.body, contentType: got.contentType ?? undefined, sha256: sha256Of(got.body) };
}

/** A write-once object is reserved by its listed size; the bounded read holds it only if it fits. */
async function copyWriteOnce(transfer: Transfer) {
  const { to, object } = transfer;
  const source = await readSource(transfer);
  if (!source) return SOURCE_MISSING;
  const put = await to.store.putCreateOnly(object.key, source.body, source.contentType);
  const wrote = wroteIt(object, put.status === 'created');
  return { size: source.body.length, sha256: source.sha256, wrote };
}

/**
 * A ref may have changed since its listing: both sizes are asked first and the lease ensured for both (no read
 * is wasted), and both reads are bounded, so a change between the size and the read is caught too.
 */
async function copyMutable(transfer: Transfer) {
  const { from, to, object, options, lease } = transfer;
  const sourceSize = await objectSize(from, object.key);
  if (sourceSize === null) return SOURCE_MISSING;
  if (sourceSize > options.limit) throw tooLarge(options.limit);
  const targetSize = (await objectSize(to, object.key)) ?? 0;
  lease.ensure(sourceSize + targetSize);
  const source = await readSource(transfer, targetSize);
  if (!source) return SOURCE_MISSING;
  const there = await readWithin(to.store, object.key, lease, source.body.length);
  return writeRef(transfer, source, there);
}

type Readable = Exclude<BoundedRead, { status: 'larger' }>;
type SourceBody = { body: Buffer; contentType: string | undefined; sha256: string };

async function writeRef({ to, object, options }: Transfer, source: SourceBody, there: Readable) {
  const copied = { size: source.body.length, sha256: source.sha256 };
  if (there.status === 'missing') {
    options.onRefWrite?.(object.key, source.sha256);
    const put = await to.store.putCreateOnly(object.key, source.body, source.contentType);
    if (put.status === 'exists') throw new WriteRace('the target object appeared while it was copied');
    return { ...copied, wrote: true };
  }
  if (sha256Of(there.body) === source.sha256) return { ...copied, wrote: wroteIt(object, false) };
  if (object.preexisting && !options.ownPreviousCopy) throw targetConflict();
  options.onRefWrite?.(object.key, source.sha256);
  const put = await to.store.putIfMatch(object.key, source.body, there.token, source.contentType);
  if (put.status !== 'ok') throw new WriteRace('the target object changed while it was copied');
  return { ...copied, wrote: wroteIt(object, false) };
}

/** The target holds its own, different version of an object; the move never replaces it. */
export function targetConflict(): MoveError {
  const message = 'The new storage already holds a different version of a file, and the move does not replace it.';
  return new MoveError(TARGET_CONFLICT, message);
}

function tooLarge(limit: number): MoveError {
  return new MoveError(OBJECT_TOO_LARGE, `An object is larger than the new storage takes (${limit} bytes).`);
}

function isTransient(error: unknown): boolean {
  if (error instanceof WriteRace) return true;
  return error instanceof StoreError && (error.kind === 'unavailable' || error.kind === 'ambiguous');
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs `attempt` up to `tries` times while it fails for a passing reason, waiting longer each time. */
export async function withRetries<T>(
  attempt: () => Promise<T>,
  { tries = TRANSFER_TRIES, retryDelayMs = 250 }: { tries?: number; retryDelayMs?: number },
): Promise<T> {
  for (let attemptNo = 1; ; attemptNo += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (attemptNo >= tries || !isTransient(error)) throw error;
      await pause(retryDelayMs * 2 ** (attemptNo - 1));
    }
  }
}
