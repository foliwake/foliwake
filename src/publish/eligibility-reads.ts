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
import { StoreError } from '../store/errors.js';
import type { Store } from '../store/types.js';

export type BoundedRead =
  | { status: 'ok'; bytes: Buffer }
  | { status: 'missing' }
  | { status: 'oversize'; size: number }
  | { status: 'damaged'; why: string }
  | { status: 'unbounded' };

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
   * before they report its size (the SQLite store) is then never asked for bytes beyond the budget. Without
   * `head` such a read is `unbounded`.
   */
  sizeFirst?: boolean;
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
  if (!store.head) return { status: 'unbounded' };
  const facts = await store.head(key);
  if (facts.status !== 'ok') return { status: 'missing' };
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
    return { status: 'damaged', why: error.message };
  }
}

/** A root that passed the parser, or why it cannot be used. */
export type RootRead = { ok: true; root: EligibilityRoot } | { ok: false; why: string };

/** Reads and parses a root of this site and channel by its digest. */
export async function readRoot(store: Store, site: string, channel: Channel, digest: Digest): Promise<RootRead> {
  const read = await readBounded(store, eligibilityPieceKey(channel, digest), ELIGIBILITY_LIMITS.rootMaxBytes);
  if (read.status !== 'ok') return { ok: false, why: `root ${digest} is ${read.status}` };
  const parsed = parseRoot(read.bytes, { digest, site, channel });
  if (!parsed.ok) return { ok: false, why: `root ${digest}: ${parsed.code} (${parsed.message})` };
  return { ok: true, root: parsed.value };
}

/** Reads the bytes of a shard by digest (parsed by the merge for the place it is used at). */
export async function readShardBytes(store: Store, channel: Channel, digest: Digest): Promise<BoundedRead> {
  return readBounded(store, eligibilityPieceKey(channel, digest), ELIGIBILITY_LIMITS.shardMaxBytes);
}

/** A head record of the release, or why there is none to use (`absent`: no object at its key). */
export type HeadRead = { ok: true; head: EligibilityHeadRecord } | { ok: false; absent: boolean; why: string };

export async function readHead(store: Store, site: string, channel: Channel, id: SiteReleaseId): Promise<HeadRead> {
  const read = await readBounded(store, eligibilityHeadKey(channel, id), ELIGIBILITY_LIMITS.headMaxBytes);
  if (read.status === 'missing') return { ok: false, absent: true, why: `no head record for ${id}` };
  if (read.status !== 'ok') return { ok: false, absent: false, why: `head record of ${id} is ${read.status}` };
  const parsed = parseHeadRecord(read.bytes, { site, channel, siteRelease: id });
  if (!parsed.ok) return { ok: false, absent: false, why: `head record of ${id}: ${parsed.code} (${parsed.message})` };
  return { ok: true, head: parsed.value };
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
