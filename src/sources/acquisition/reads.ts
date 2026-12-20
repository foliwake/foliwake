// The reads of a pinned commit (moved out of acquire.ts): read() of a selected blob, and readOutside() of one listed
// blob that `include` does not select (a table file only waiting code names, structured-content.md §5.5),
// downloaded on demand against the same pin with a budget of its own, so it never spends the job's budgets.
import type { RepositoryEntry, RepositoryPin } from '../plugin-api.js';
import type { AcquisitionCache, Lease } from './cache.js';
import { fail } from './errors.js';
import type { TreeRow } from './githash.js';
import type { ProviderContext } from './provider.js';
import { isHiddenPath } from './request.js';

export type Pinned = {
  pin: RepositoryPin;
  entries: readonly RepositoryEntry[];
  byPath: Map<string, { entry: RepositoryEntry; selected: boolean; capped: boolean }>;
};

/** The budget of one readOutside(): its own bytes and requests, never the job's. */
export interface OutsideBudget {
  maxBytes: number;
  counter: { bytes: number; max: number };
}

/** Requests of one readOutside(): a blob and GitHub's by-id fallback, each retried once. */
const OUTSIDE_REQUESTS = 4;

export interface PinReads {
  done: Pinned | null;
  cache: AcquisitionCache;
  cap: number;
  hidden: boolean;
  op: { signal: AbortSignal; deadline: number };
  /** Downloads one blob by id into the cache, on the provider context of `budget`. */
  download(row: TreeRow, lease: Lease, budget: OutsideBudget): Promise<void>;
}

/** The provider context of a readOutside(): the job's, with a budget of its own. */
export function outsideProvider(base: ProviderContext, budget: OutsideBudget): ProviderContext {
  const own = { requests: 0, downloaded: 0, maxDownloadBytes: budget.maxBytes + 64 * 1024 };
  return { ...base, client: { ...base.client, budget: own, maxRequests: OUTSIDE_REQUESTS } };
}

const notRegular = (e: RepositoryEntry): string =>
  e.type === 'tree' ? 'a directory' : e.type === 'commit' ? 'a submodule' : 'a symbolic link';

function pinnedEntry(reads: PinReads, path: string, what: string) {
  if (!reads.done) throw fail('SOURCE_INVALID_OUTPUT', `${what}() before pin(): call pin() first`, { retryable: false });
  const hit = typeof path === 'string' ? reads.done.byPath.get(path) : undefined; // byte-exact, case kept
  if (!hit) throw fail('SOURCE_ITEM_MISSING', `${what}(): the path is not in the pinned tree`, { retryable: false });
  const e = hit.entry;
  if (e.type !== 'blob' || e.mode === '120000') {
    throw fail('SOURCE_UNSUPPORTED', `${what}(): not a regular file (${notRegular(e)})`, { retryable: false });
  }
  return hit;
}

function tooLarge(what: string, size: number, maxBytes: number): Error {
  return fail('SOURCE_LIMIT_EXCEEDED', `${what}(): the file has ${size} bytes (limit ${maxBytes})`, { retryable: false });
}

/** Bytes of one selected blob of the pinned tree, re-hashed against its blob id by the cache. */
export async function readPinned(reads: PinReads, path: string, maxBytes: number): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw fail('SOURCE_INVALID_OUTPUT', 'read(): maxBytes must be a non-negative integer', { retryable: false });
  }
  const hit = pinnedEntry(reads, path, 'read');
  const e = hit.entry;
  if (!hit.selected) {
    const why = "read(): the file is excluded by this session's include filter (it was not downloaded)";
    throw fail('SOURCE_UNSUPPORTED', why, { retryable: false });
  }
  if (hit.capped) {
    const why = `read(): the file is larger than the engine's per-file cap of ${reads.cap} bytes`;
    throw fail('SOURCE_LIMIT_EXCEEDED', why, { retryable: false });
  }
  if (!e.readable) throw fail('SOURCE_UNAVAILABLE', 'read(): the file is not stored', { retryable: true });
  if (e.size !== null && e.size > maxBytes) throw tooLarge('read', e.size, maxBytes);
  const bytes = await reads.cache.readObject(e.oid);
  if (bytes.byteLength > maxBytes) throw tooLarge('read', bytes.byteLength, maxBytes);
  return bytes;
}

async function downloadOutside(reads: PinReads, e: RepositoryEntry, maxBytes: number): Promise<void> {
  const lease = await reads.cache.takeAcquireLease(reads.op.deadline, reads.op.signal);
  try {
    const row: TreeRow = { path: e.path, type: 'blob', mode: e.mode, oid: e.oid, size: e.size };
    await reads.download(row, lease, { maxBytes, counter: { bytes: 0, max: maxBytes } });
  } finally {
    reads.cache.release(lease);
  }
  if (!reads.cache.hasObject(e.oid)) {
    const why = `readOutside(): the file is larger than ${maxBytes} bytes or the engine's cap`;
    throw fail('SOURCE_LIMIT_EXCEEDED', why, { retryable: false });
  }
}

/** Bytes of one listed regular blob outside the selection; a selected path reads as read() does. */
export async function readOutside(reads: PinReads, path: string, maxBytes: number): Promise<Uint8Array> {
  const hit = pinnedEntry(reads, path, 'readOutside');
  if (hit.selected) return readPinned(reads, path, maxBytes);
  const e = hit.entry;
  if (!reads.hidden && isHiddenPath(path)) {
    throw fail('SOURCE_UNSUPPORTED', 'readOutside(): a hidden path', { retryable: false });
  }
  if (e.size !== null && e.size > maxBytes) throw tooLarge('readOutside', e.size, maxBytes);
  if (!reads.cache.hasObject(e.oid)) await downloadOutside(reads, e, maxBytes);
  const bytes = await reads.cache.readObject(e.oid);
  if (bytes.byteLength > maxBytes) throw tooLarge('readOutside', bytes.byteLength, maxBytes);
  return bytes;
}
