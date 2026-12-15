// What an origin in a small runtime may hold and do. A Worker has 128 MiB per isolate, shared by every
// request it is serving; going over ends them all, so these limits fail one request instead.
import { type GetResult, type Store, StoreError, type StreamResult } from '@foliwake/versioned-repository/store';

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

type StreamingReads = { getStream(key: string): Promise<StreamResult> };

function tooLarge(key: string, size: number, maxBytes: number): StoreError {
  return new StoreError('unavailable', `${key} is ${size} bytes, over the ${maxBytes} this runtime reads whole`);
}

/** A store whose reads refuse an object over `maxBytes`, knowing its size before reading it. */
export function createBoundedStore(streaming: StreamingReads, maxBytes: number): Pick<Store, 'get'> {
  return {
    async get(key): Promise<GetResult> {
      const opened = await streaming.getStream(key);
      if (opened.status !== 'ok') return { status: 'missing' };
      if (opened.size > maxBytes) {
        await opened.stream.cancel();
        throw tooLarge(key, opened.size, maxBytes);
      }
      const body = Buffer.from(await new Response(opened.stream).arrayBuffer());
      return { status: 'ok', body, token: opened.token ?? '', contentType: opened.contentType };
    },
  };
}
