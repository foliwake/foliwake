// The records of a storage move: one move row per move and one ledger row per object of the site's bucket.
// The copy and the check work object by object from the ledger, so a run that stops (a crash, a stop, a
// failure) goes on later where it was: an object already checked is never read or written again.
//
// The tables themselves are in ./move-ledger.ts; this file holds the shapes, the limits and the errors.
import type { BucketAdmin } from '../../store/bucket-admin.js';
import type { BoundedStore } from './bounded-read.js';
import { isProtectedKey } from './protected-keys.js';

/** Where a move is (`storage_moves.state`). */
export type MoveState =
  'copying' | 'verifying' | 'switching' | 'finishing' | 'stopped' | 'failed' | 'done' | 'cancelling' | 'cancelled';

/** What the owner sees as the current step. */
export type MoveStep = 'copy' | 'verify' | 'switch' | 'caches';

/** One object's progress: listed in the source, copied to the target, read back and found equal. */
export type ObjectState = 'listed' | 'copied' | 'verified';

/** A storage place as the move record keeps it: names of key variables, never their values. */
export interface StoragePlace {
  kind: 'local' | 'r2' | 's3' | 'other';
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyEnv?: string;
  secretKeyEnv?: string;
}

export interface MoveRecord {
  id: string;
  site: string;
  state: MoveState;
  step: MoveStep;
  from: StoragePlace;
  to: StoragePlace;
  fromTarget: string;
  toTarget: string;
  ontoPrevious: boolean;
  objectsTotal: number | null;
  bytesTotal: number | null;
  objectsCopied: number;
  bytesCopied: number;
  objectsVerified: number;
  /**
   * The number of the last complete listing pass of the source (0: none yet): the ledger point a delta
   * compares with. A pass that was interrupted is not complete; the next one gets a new number.
   */
  lastPass: number;
  /** When the target was listed to learn what it held before the move wrote anything. */
  targetListedAt: string | null;
  requestedBy: string;
  startedAt: string;
  updatedAt: string;
}

/** What a new move row needs; the rest starts empty. */
export type NewMove = Pick<
  MoveRecord,
  'id' | 'site' | 'from' | 'to' | 'fromTarget' | 'toTarget' | 'ontoPrevious' | 'requestedBy'
>;

/** One object in the ledger. */
export interface LedgerObject {
  key: string;
  size: number;
  /** SHA-256 (hex) of the bytes copied, or the one the local source recorded; null until known. */
  sha256: string | null;
  state: ObjectState;
  /** This move created the object in the target (a cancel deletes exactly these). */
  wrote: boolean;
  /** The target held the object before the move wrote anything (a move onto the kept old copy). */
  preexisting: boolean;
  mutable: boolean;
  /** The listing pass that last saw the object in the source. */
  pass: number;
}

/** An object of a source listing as the ledger takes it. */
export interface ListedObject {
  key: string;
  size: number;
  sha256?: string;
}

/** What one listing pass found against the ledger. */
export interface ListingDelta {
  /** This pass's number (passes that were interrupted used numbers too). */
  pass: number;
  /** Keys the last complete pass did not have. */
  added: number;
  /**
   * Keys whose size or recorded hash differ from the last complete pass (also when an interrupted pass already
   * recorded the change), and every mutable key copied since (re-checked on each pass).
   */
  changed: number;
  /** Keys of the ledger that this listing no longer has. */
  vanished: number;
  objects: number;
  bytes: number;
}

/** The counters of the move row. */
export interface MoveCounts {
  objectsTotal: number;
  bytesTotal: number;
  objectsCopied: number;
  bytesCopied: number;
  objectsVerified: number;
}

/** The ledger of moves: the only way the copy and the check read and write state. Every call names its move. */
export interface MoveLedger {
  createMove(move: NewMove): Promise<MoveRecord>;
  getMove(id: string): Promise<MoveRecord | null>;
  setMoveState(id: string, state: MoveState, step: MoveStep): Promise<void>;
  /** Records one listing pass (keys upserted, deltas counted); answers what changed since the last pass. */
  recordListing(id: string, pages: AsyncIterable<ListedObject[]>): Promise<ListingDelta>;
  /**
   * Records every key the target holds, once per move and before the move writes anything. A key in that set
   * is the target's own for the whole move, whichever pass first shows it in the source. Answers how many.
   */
  recordTargetKeys(id: string, pages: AsyncIterable<{ key: string }[]>): Promise<number>;
  /** Up to `limit` objects in `state`, after `afterKey` in key order. */
  objectsIn(id: string, state: ObjectState, afterKey: string, limit: number): Promise<LedgerObject[]>;
  markCopied(id: string, key: string, facts: { size: number; sha256: string; wrote: boolean }): Promise<void>;
  markVerified(id: string, key: string): Promise<void>;
  /** Forgets an object the source no longer has (a mutable key that was removed). */
  forget(id: string, key: string): Promise<void>;
  /** Of the objects still to copy: the largest, and how many are over `limit` bytes. */
  sizeFacts(id: string, limit: number): Promise<{ largest: number; overLimit: number }>;
  /** Recomputes the move row's counters from the ledger rows and answers them. */
  refreshCounts(id: string): Promise<MoveCounts>;
  vanishedKeys(id: string, limit: number): Promise<string[]>;
}

/** The two ends of a copy: the store port with bounded reads for bytes, the admin for listings and deletes. */
export interface Place {
  store: BoundedStore;
  admin: BucketAdmin;
}

// ---------------------------------------------------------------- limits

/** Objects transferred at once. */
export const COPY_CONCURRENCY = 8;
/** Bytes held in memory by transfers in flight (one object is read whole, as the store does). */
export const IN_FLIGHT_BYTES = 256 * 1024 * 1024;
/**
 * The largest object a move copies: it reads, hashes and writes each object whole, so an object is never larger than
 * what a move may hold. Every storage takes one of this size in one write (a local bucket 1 GB, S3 and R2 5 GiB).
 */
export const OBJECT_LIMIT = IN_FLIGHT_BYTES;
/** Tries of one object's transfer when the store is unavailable or a write's outcome is unknown. */
export const TRANSFER_TRIES = 3;

/** A validation receipt (src/files/upload/receipts.ts): merged into the new storage's, never copied (./receipts.ts). */
export const RECEIPTS = 'file-facts/';
export const isReceiptKey = (key: string): boolean => key.startsWith(RECEIPTS);

/**
 * Keys a move never copies as objects: probe objects, the bucket's own binding (the move writes the target's), the
 * sessions and claims of uploads (src/files/upload), which name the old storage's multipart uploads and change while
 * they run, so an upload in flight starts again on the new storage; receipts; and the protected keys of the media
 * catalog, which has steps of its own (./catalog-move.ts).
 */
export function isMovedKey(key: string): boolean {
  if (key.startsWith('_probe/') || key.startsWith('uploads/') || key === 'site.json') return false;
  return !isReceiptKey(key) && !isProtectedKey(key);
}

// ---------------------------------------------------------------- errors

/** An object is larger than a move copies. */
export const OBJECT_TOO_LARGE = 'STORAGE_MOVE_OBJECT_TOO_LARGE';
/** An object read back from the target differs from what was copied, and the move may not replace it. */
export const VERIFY_FAILED = 'STORAGE_MOVE_VERIFY_FAILED';
/** The target holds its own, different version of an object (one it held before the move). */
export const TARGET_CONFLICT = 'STORAGE_MOVE_TARGET_CONFLICT';
/** A write-once object listed in the source is gone from it. */
export const SOURCE_OBJECT_MISSING = 'STORAGE_MOVE_SOURCE_MISSING';
/** The move row is not in the ledger. */
export const MOVE_UNKNOWN = 'STORAGE_MOVE_UNKNOWN';
/** Other work of the site did not end in time for the switch (nothing was switched). */
export const SWITCH_BUSY = 'STORAGE_MOVE_BUSY';
/** Under the site's locks, an object of the current storage was not copied and checked. */
export const MOVE_INCOMPLETE = 'STORAGE_MOVE_INCOMPLETE';
/** Recovery took the move's operation (its process stalled); this run stops. */
export const MOVE_CLAIM_LOST = 'STORAGE_MOVE_CLAIM_LOST';

/** The new storage held a media catalog before: it serves no other (media-catalog.md §2.4). */
export const TARGET_USED = 'STORAGE_TARGET_USED';
/** An ordinary reader refuses the media catalog, in the current storage or as it is in the new one. */
export const JOURNAL_DAMAGED = 'STORAGE_MOVE_JOURNAL_DAMAGED';
/** The media catalog's journal has no sequence left for the epoch a move opens. */
export const JOURNAL_FULL = 'STORAGE_MOVE_JOURNAL_FULL';
/** A storage did not give the media catalog in a reader's time: the move goes on when resumed. */
export const JOURNAL_NOT_READY = 'STORAGE_MOVE_JOURNAL_NOT_READY';

export type MoveErrorCode =
  | typeof TARGET_USED
  | typeof JOURNAL_DAMAGED
  | typeof JOURNAL_FULL
  | typeof JOURNAL_NOT_READY
  | typeof OBJECT_TOO_LARGE
  | typeof VERIFY_FAILED
  | typeof TARGET_CONFLICT
  | typeof SOURCE_OBJECT_MISSING
  | typeof MOVE_UNKNOWN
  | typeof SWITCH_BUSY
  | typeof MOVE_INCOMPLETE
  | typeof MOVE_CLAIM_LOST;

/** A failure of the copy or the check. The message names no key, bucket or path: callers may show it. */
export class MoveError extends Error {
  readonly code: MoveErrorCode;
  readonly retryable: boolean;

  constructor(code: MoveErrorCode, message: string, { retryable = false }: { retryable?: boolean } = {}) {
    super(message);
    this.name = 'MoveError';
    this.code = code;
    this.retryable = retryable;
  }
}
