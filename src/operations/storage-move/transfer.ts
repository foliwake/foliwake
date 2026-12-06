// One object's transfer from the source store to the target store: read it whole, hash it (SHA-256), write
// it. A write-once object is written create-only: an object already at its key is left as it is (the check
// pass reads it back). A mutable object (a ref) is compared with the target's and replaced at its token
// when it differs. A store that is unavailable, or a write whose outcome is unknown, is tried again.
import { createHash } from 'node:crypto';

import { StoreError } from '../../store/errors.js';
import type { Store } from '../../store/types.js';
import { type LedgerObject, MoveError, OBJECT_TOO_LARGE, TRANSFER_TRIES } from './records.js';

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
  tries?: number;
  /** The wait before the second try; it doubles for each further try. */
  retryDelayMs?: number;
}

/** A conditional write lost against another write: read both sides again. */
class WriteRace extends Error {}

export const sha256Of = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Copies one object; answers what was copied, or SOURCE_MISSING. */
export function transferObject(
  from: Store,
  to: Store,
  object: LedgerObject,
  options: TransferOptions,
): Promise<Transferred | typeof SOURCE_MISSING> {
  const copy = object.mutable ? copyMutable : copyWriteOnce;
  return withRetries(() => copy(from, to, object, options.limit), options);
}

/**
 * An object the target held before the move is never counted as written by it. Any other object at the key
 * was written by this move: the target held nothing else of the site when the move began.
 */
const wroteIt = (object: LedgerObject, created: boolean): boolean => created || !object.preexisting;

async function readSource(from: Store, key: string, limit: number) {
  const got = await from.get(key);
  if (got.status === 'missing') return null;
  if (got.body.length > limit) throw tooLarge(limit);
  return { body: got.body, contentType: got.contentType ?? undefined, sha256: sha256Of(got.body) };
}

async function copyWriteOnce(from: Store, to: Store, object: LedgerObject, limit: number) {
  const source = await readSource(from, object.key, limit);
  if (!source) return SOURCE_MISSING;
  const put = await to.putCreateOnly(object.key, source.body, source.contentType);
  const wrote = wroteIt(object, put.status === 'created');
  return { size: source.body.length, sha256: source.sha256, wrote };
}

async function copyMutable(from: Store, to: Store, object: LedgerObject, limit: number) {
  const source = await readSource(from, object.key, limit);
  if (!source) return SOURCE_MISSING;
  const copied = { size: source.body.length, sha256: source.sha256 };
  const there = await to.get(object.key);
  if (there.status === 'missing') {
    const put = await to.putCreateOnly(object.key, source.body, source.contentType);
    if (put.status === 'exists') throw new WriteRace('the target object appeared while it was copied');
    return { ...copied, wrote: true };
  }
  if (sha256Of(there.body) === source.sha256) return { ...copied, wrote: wroteIt(object, false) };
  const put = await to.putIfMatch(object.key, source.body, there.token, source.contentType);
  if (put.status !== 'ok') throw new WriteRace('the target object changed while it was copied');
  return { ...copied, wrote: wroteIt(object, false) };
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
