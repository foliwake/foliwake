// The publisher's reads of index objects: a root or a shard by digest, a head record by release id, each
// with the ceiling of its kind, and the summary a site release carries (its `eligibility` field, else its
// head record). A missing, oversize or refused piece is an answer here, never an empty set; a store
// failure is thrown, as for any record the operation reads.
import {
  type Channel,
  type Digest,
  type EligibilityField,
  type EligibilityHeadRecord,
  type EligibilityRoot,
  ELIGIBILITY_LIMITS,
  eligibilityHeadKey,
  eligibilityPieceKey,
  parseEligibilityField,
  parseHeadRecord,
  parseRoot,
} from '@foliwake/release-formats/eligibility';

import type { SiteReleaseId, SiteReleaseRecord } from './records.js';
import { reportStoreIntegrityFailure } from '@foliwake/versioned-repository/store';

import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';

export type BoundedRead =
  | { status: 'ok'; bytes: Buffer }
  | { status: 'missing' }
  | { status: 'oversize'; size: number }
  | { status: 'damaged'; why: string }
  | { status: 'unbounded' }
  | { status: 'late' };

/**
 * What a read may take: at most `ceiling` bytes, and only if `admit` (called once, synchronously, with the
 * object's size before its bytes are read) agrees. A caller that shares a byte budget between reads made at
 * once reserves it in `admit`.
 */
export interface ReadLimit {
  ceiling: number;
  admit?: (size: number) => boolean;
  /**
   * Ask the store for the size (`head`) before the object is opened: a store whose reads load the whole object
   * before they report its size (the SQLite store) is then never asked for bytes beyond the limit. `required`:
   * a store without `head` gives `unbounded`; `preferred`: it is read as it can be.
   */
  sizeFirst?: 'required' | 'preferred';
  /** Checked again right before the object is opened (after its size): false gives `late`. */
  stillInTime?: () => boolean;
}

const admits = (limit: ReadLimit, size: number): boolean => size <= limit.ceiling && (limit.admit?.(size) ?? true);

/** The bytes of a stream that should hold `size` bytes; null when it holds more. */
async function streamBytes(stream: ReadableStream<Uint8Array>, size: number): Promise<Buffer | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks, total);
    total += value.byteLength;
    if (total > size) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

/** The size from `head`, admitted, then the bytes, which must be exactly that size. */
async function readSizeFirst(store: Store, key: string, limit: ReadLimit): Promise<BoundedRead> {
  if (!store.head) return limit.sizeFirst === 'required' ? { status: 'unbounded' } : readLimited(store, key, limit);
  const facts = await store.head(key);
  if (facts.status !== 'ok') return { status: 'missing' };
  if (limit.stillInTime && !limit.stillInTime()) return { status: 'late' };
  if (!admits(limit, facts.size)) return { status: 'oversize', size: facts.size };
  const read = await readLimited(store, key, { ceiling: facts.size });
  if (read.status === 'oversize') return { status: 'damaged', why: `${key}: larger than the store declared` };
  if (read.status === 'ok' && read.bytes.byteLength !== facts.size) {
    return { status: 'damaged', why: `${key}: not the size the store declared` };
  }
  return read;
}

/** One request where the store can stream: the size is known, and refused, before the bytes are read. */
async function readLimited(store: Store, key: string, limit: ReadLimit): Promise<BoundedRead> {
  if (!store.getStream) {
    const got = await store.get(key);
    if (got.status !== 'ok') return { status: 'missing' };
    if (!admits(limit, got.body.byteLength)) return { status: 'oversize', size: got.body.byteLength };
    return { status: 'ok', bytes: got.body };
  }
  const opened = await store.getStream(key);
  if (opened.status === 'missing') return { status: 'missing' };
  if (opened.status !== 'ok') return { status: 'damaged', why: `${key}: the store answered ${opened.status}` };
  if (!admits(limit, opened.size)) {
    await opened.stream.cancel();
    return { status: 'oversize', size: opened.size };
  }
  const bytes = await streamBytes(opened.stream, opened.size);
  if (bytes?.byteLength !== opened.size) return { status: 'damaged', why: `${key}: not the size the store declared` };
  return { status: 'ok', bytes };
}

/**
 * Reads an object within `limit` (a number is a ceiling). An object the store itself finds damaged (its bytes
 * do not match what it recorded) is `damaged`, an answer like `missing`; any other store failure is thrown.
 */
export async function readBounded(store: Store, key: string, limit: number | ReadLimit): Promise<BoundedRead> {
  try {
    const asked = typeof limit === 'number' ? { ceiling: limit } : limit;
    return await (asked.sizeFirst ? readSizeFirst(store, key, asked) : readLimited(store, key, asked));
  } catch (error) {
    if (!(error instanceof StoreError) || error.kind !== 'integrity') throw error;
    reportStoreIntegrityFailure(store);
    return { status: 'damaged', why: error.message };
  }
}

/**
 * The limit of an index piece: its kind's ceiling, checked from the store's size before the object is opened
 * (two requests: the size, then the bytes). A store that cannot give a size first gives `unbounded`; the step
 * does not run on such a store at all (eligibility-step.ts).
 */
export const pieceLimit = (ceiling: number, stillInTime?: () => boolean): ReadLimit => ({
  ceiling,
  sizeFirst: 'required',
  ...(stillInTime ? { stillInTime } : {}),
});

/** A root that passed the parser, or why it cannot be used. */
export type RootRead = { ok: true; root: EligibilityRoot } | { ok: false; why: string; late?: boolean };

/** Reads and parses a root of this site and channel by its digest. */
export async function readRoot(
  store: Store,
  site: string,
  channel: Channel,
  digest: Digest,
  stillInTime?: () => boolean,
): Promise<RootRead> {
  const read = await readBounded(
    store,
    eligibilityPieceKey(channel, digest),
    pieceLimit(ELIGIBILITY_LIMITS.rootMaxBytes, stillInTime),
  );
  if (read.status !== 'ok') return { ok: false, why: `root ${digest} is ${read.status}`, late: read.status === 'late' };
  const parsed = parseRoot(read.bytes, { digest, site, channel });
  if (!parsed.ok) return { ok: false, why: `root ${digest}: ${parsed.code} (${parsed.message})` };
  return { ok: true, root: parsed.value };
}

/** Reads the bytes of a shard by digest (parsed by the merge for the place it is used at). */
export async function readShardBytes(
  store: Store,
  channel: Channel,
  digest: Digest,
  stillInTime?: () => boolean,
): Promise<BoundedRead> {
  return readBounded(
    store,
    eligibilityPieceKey(channel, digest),
    pieceLimit(ELIGIBILITY_LIMITS.shardMaxBytes, stillInTime),
  );
}

/** A head record of the release, or why there is none to use (`absent`: no object at its key). */
export type HeadRead =
  { ok: true; head: EligibilityHeadRecord } | { ok: false; absent: boolean; why: string; late?: boolean };

export async function readHead(
  store: Store,
  site: string,
  channel: Channel,
  id: SiteReleaseId,
  stillInTime?: () => boolean,
): Promise<HeadRead> {
  const read = await readBounded(
    store,
    eligibilityHeadKey(channel, id),
    pieceLimit(ELIGIBILITY_LIMITS.headMaxBytes, stillInTime),
  );
  if (read.status === 'missing') return { ok: false, absent: true, why: `no head record for ${id}` };
  if (read.status === 'late')
    return { ok: false, absent: false, late: true, why: 'the catch-up ran past its time bound' };
  if (read.status !== 'ok') {
    return refusedHead(store, `head record of ${id} is ${read.status}`, read.status === 'damaged');
  }
  const parsed = parseHeadRecord(read.bytes, { site, channel, siteRelease: id });
  if (parsed.ok) return { ok: true, head: parsed.value };
  const why = `head record of ${id}: ${parsed.code} (${parsed.message})`;
  return refusedHead(store, why, !NOT_DAMAGE.has(parsed.code));
}

/** Parse refusals that need not be damage: a format or a size a newer engine may write. */
const NOT_DAMAGE: ReadonlySet<string> = new Set(['unknown_format', 'oversize']);

/** A head record refused; `damage` (bytes that cannot be a head record of this release) is also reported. */
function refusedHead(store: Store, why: string, damage: boolean): HeadRead {
  if (damage) reportStoreIntegrityFailure(store);
  return { ok: false, absent: false, why };
}

/**
 * What a site release says about its sets. `field`: its valid `eligibility` field. `malformed`: a field that is
 * not one of the two forms (unknown lineage). `none`: no field.
 */
export type FieldSummary =
  { kind: 'field'; field: EligibilityField } | { kind: 'malformed'; why: string } | { kind: 'none' };

export function fieldOf(record: SiteReleaseRecord): FieldSummary {
  if (!Object.hasOwn(record, 'eligibility')) return { kind: 'none' };
  const parsed = parseEligibilityField((record as { eligibility?: unknown }).eligibility);
  return parsed.ok ? { kind: 'field', field: parsed.value } : { kind: 'malformed', why: parsed.message };
}
