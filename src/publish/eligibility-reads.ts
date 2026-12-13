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
import type { Store } from '../store/types.js';

export type BoundedRead =
  { status: 'ok'; bytes: Buffer } | { status: 'missing' } | { status: 'oversize'; size: number };

/** Reads an object of at most `ceiling` bytes; a larger one is refused from its size first when the store can say. */
export async function readBounded(store: Store, key: string, ceiling: number): Promise<BoundedRead> {
  if (store.head) {
    const facts = await store.head(key);
    if (facts.status === 'missing') return { status: 'missing' };
    if (facts.size > ceiling) return { status: 'oversize', size: facts.size };
  }
  const got = await store.get(key);
  if (got.status !== 'ok') return { status: 'missing' };
  if (got.body.byteLength > ceiling) return { status: 'oversize', size: got.body.byteLength };
  return { status: 'ok', bytes: got.body };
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
  if (read.status === 'oversize') return { ok: false, absent: false, why: `head record of ${id} is oversize` };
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
