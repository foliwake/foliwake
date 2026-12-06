// One object's transfer from the source store to the target store: read it whole, hash it (SHA-256), write
// it. A write-once object is written create-only: an object already at its key is left as it is (the check
// pass reads it back). A mutable object (a ref) is compared with the target's and replaced at its token
// when it differs, unless the target held it before the move (then only its own old copy's refs may be).
// A store that is unavailable, or a write whose outcome is unknown, is tried again.
import { createHash } from 'node:crypto';

import { StoreError } from '../../store/errors.js';
import type { Store } from '../../store/types.js';
import type { Lease } from './pool.js';
import { type LedgerObject, MoveError, OBJECT_TOO_LARGE, TARGET_CONFLICT, TRANSFER_TRIES } from './records.js';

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
  tries?: number;
  /** The wait before the second try; it doubles for each further try. */
  retryDelayMs?: number;
}

/** A conditional write lost against another write: read both sides again. */
class WriteRace extends Error {}

/** No share of the byte budget (a caller outside the pool). */
const UNBOUNDED: Lease = { reserved: Number.POSITIVE_INFINITY, ensure: () => undefined };

interface Transfer {
  from: Store;
  to: Store;
  object: LedgerObject;
  options: TransferOptions;
  lease: Lease;
}

export const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** The bytes a transfer of `object` holds: a ref is compared with the target's, so it holds two bodies. */
export const bytesHeldBy = (object: LedgerObject): number => (object.mutable ? 2 * object.size : object.size);

/** Copies one object; answers what was copied, or SOURCE_MISSING. */
export function transferObject(
  from: Store,
  to: Store,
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

/** The source's bytes, charged to the lease (twice for a ref: the target's body comes next). */
async function readSource({ from, object, options, lease }: Transfer) {
  const got = await from.get(object.key);
  if (got.status === 'missing') return null;
  if (got.body.length > options.limit) throw tooLarge(options.limit);
  lease.ensure(object.mutable ? 2 * got.body.length : got.body.length);
  return { body: got.body, contentType: got.contentType ?? undefined, sha256: sha256Of(got.body) };
}

async function copyWriteOnce(transfer: Transfer) {
  const { to, object } = transfer;
  const source = await readSource(transfer);
  if (!source) return SOURCE_MISSING;
  const put = await to.putCreateOnly(object.key, source.body, source.contentType);
  const wrote = wroteIt(object, put.status === 'created');
  return { size: source.body.length, sha256: source.sha256, wrote };
}

async function copyMutable(transfer: Transfer) {
  const { to, object, options, lease } = transfer;
  const source = await readSource(transfer);
  if (!source) return SOURCE_MISSING;
  const copied = { size: source.body.length, sha256: source.sha256 };
  const there = await to.get(object.key);
  if (there.status === 'missing') {
    const put = await to.putCreateOnly(object.key, source.body, source.contentType);
    if (put.status === 'exists') throw new WriteRace('the target object appeared while it was copied');
    return { ...copied, wrote: true };
  }
  lease.ensure(source.body.length + there.body.length);
  if (sha256Of(there.body) === source.sha256) return { ...copied, wrote: wroteIt(object, false) };
  if (object.preexisting && !options.ownPreviousCopy) throw targetConflict();
  const put = await to.putIfMatch(object.key, source.body, there.token, source.contentType);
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
