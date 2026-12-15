// What an origin in a small runtime may hold and do. A Worker has 128 MiB per isolate, shared by every
// request it is serving; going over ends them all, so these limits fail one request instead.
import {
  type BoundedReadOptions,
  type BoundedReadResult,
  type BoundedReads,
  type GetResult,
  type Store,
  StoreError,
  readBounded,
} from '@foliwake/versioned-repository/store';

export interface ReadLimits {
  /** The largest object read whole. A larger one fails its request, before any of its bytes are read. */
  maxObjectBytes: number;
  /** Parsed records kept, counted by the memory they hold. */
  recordCacheBytes: number;
  bodyCacheBytes: number;
  /** Parsed indexes and sitemaps kept, counted by the memory they hold. */
  indexCacheBytes: number;
  /** Proofs that a media key or code file is committed. */
  evidenceBytes: number;
  /**
   * How many releases one history walk reads. A walk that reaches it before the end of the chain answers 503,
   * never 404; the next walk goes on below what this one kept (chain-walks.ts).
   */
  maxHistoryReleases: number;
  /**
   * The largest code or media file delivered. Delivery spends CPU on every byte it hashes, so a larger
   * one is refused, by its size in the store, before any of it is read.
   */
  maxAssetBytes: number;
}

const MEBIBYTE = 1024 * 1024;

/**
 * Memory one byte of JSON holds once parsed: 1.6 to 1.73, measured on content release records of 1,000 to
 * 200,000 entries (test/origin-limits/record-memory-probe.mjs). Reading one holds more until the parse
 * ends, about 4.4 times its size, because its bytes and its text are alive too.
 */
export const HEAP_BYTES_PER_RECORD_BYTE = 1.75;

/**
 * For a 128 MiB Worker isolate. The caches together may hold 52 MiB. A record at the limit peaks at
 * 52 MiB while it is read, measured, and then fits the record cache, so that a miss does not read it again.
 * At about 670 bytes per page, the limit is about 18,800 pages.
 */
export const WORKER_READ_LIMITS: ReadLimits = {
  maxObjectBytes: 12 * MEBIBYTE,
  recordCacheBytes: 32 * MEBIBYTE,
  bodyCacheBytes: 8 * MEBIBYTE,
  indexCacheBytes: 8 * MEBIBYTE,
  evidenceBytes: 4 * MEBIBYTE,
  maxHistoryReleases: 100,
  maxAssetBytes: 100 * MEBIBYTE,
};

function tooLarge(key: string, size: number, maxBytes: number): StoreError {
  return new StoreError('unavailable', `${key} is ${size} bytes, over the ${maxBytes} this runtime reads whole`);
}

/** A bounded read as get() answers it: an object over the ceiling is the error `refuse` makes of its size. */
export function wholeObjectOf(read: BoundedReadResult, refuse: (size: number) => Error): GetResult {
  if (read.status === 'missing') return read;
  if (read.status === 'too_large') throw refuse(read.size);
  return { status: 'ok', body: read.body, token: read.token ?? '', contentType: read.contentType };
}

/** A store's whole read and its bounded read, both present. */
export type BoundedStore = Required<Pick<Store, 'readBounded'>> & {
  get(key: string, options?: BoundedReadOptions): Promise<GetResult>;
};

/**
 * A store whose reads refuse an object over `maxBytes`, knowing its size before reading it (readBounded of the
 * store package). get() throws on a larger object. readBounded() takes the caller's own ceiling, never above
 * `maxBytes`, and answers a larger object as `too_large`: an index shard is read with the shard's ceiling. Its
 * options (the caller's signal and admission) reach the read below.
 */
export function createBoundedStore(reads: BoundedReads, maxBytes: number): BoundedStore {
  return {
    async get(key, options): Promise<GetResult> {
      const read = await readBounded(reads, key, maxBytes, options);
      return wholeObjectOf(read, (size) => tooLarge(key, size, maxBytes));
    },
    readBounded: (key, ceiling, options) => readBounded(reads, key, Math.min(ceiling, maxBytes), options),
  };
}
