// The eligibility step of every writer of a site release (design §6.2, §6.3): plan the index from the
// release `parent` names (the same captured base that gives the CAS token), upload its shards and then its
// root create-only, and put the field into the site release record before that record is uploaded. No
// write follows the CAS: pieces of an attempt that never commits are orphans nothing names.
import { type Channel, type StoredPiece, eligibilityPieceKey } from '@foliwake/release-formats/eligibility';

import type { PublishIntent } from './db.js';
import {
  type EligibilityParent,
  type EligibilityPlan,
  type EligibilityRequest,
  type EligibilityWarning,
  contentEntriesKey,
  eligibilityPlanner,
} from './eligibility-plan.js';
import { readBounded } from './eligibility-reads.js';
import { CATCH_UP_BOUNDS, type WalkBounds, hashesTo } from './eligibility-walk.js';
import type { LiveState } from './live-state.js';
import type { PublisherCore } from './publisher-core.js';
import { type ContentReleaseRecord, JSON_TYPE, type SiteRefRecord, type SiteReleaseRecord } from './records.js';
import * as timings from '../observability/timings.js';
import { invalidateStoreCapabilities } from '../store/capability-cache.js';
import { StoreError } from '../store/errors.js';
import { reportStoreIntegrityFailure } from '@foliwake/versioned-repository/store';
import type { Store } from '../store/types.js';

type ForEachBounded = <T>(items: readonly T[], fn: (item: T) => Promise<void>) => Promise<void>;

export type { EligibilityParent, EligibilityWarning } from './eligibility-plan.js';

/** The live release a live writer builds on: the one its captured base names as `parent`. */
export const liveParentOf = (live: Pick<LiveState, 'srId' | 'sr' | 'cr'>): EligibilityParent => ({
  id: live.srId,
  record: live.sr,
  content: live.cr,
});

/** The field the release carries after the upload, and every warning of the step. */
export interface WrittenEligibility {
  field: EligibilityPlan['field'];
  warnings: EligibilityWarning[];
}

/**
 * Uploads the pieces of a plan: every shard (a bounded number at once), then the root. A key that already
 * holds other bytes cannot be fixed by a create-only writer: the release then names no root (§6.6).
 */
export async function writeEligibilityPlan(
  store: Store,
  channel: Channel,
  plan: EligibilityPlan,
  forEachBounded: ForEachBounded,
): Promise<WrittenEligibility> {
  if (plan.pieces.length === 0 || plan.field === null) return { field: plan.field, warnings: plan.warnings };
  const put = (piece: StoredPiece) => putPiece(store, eligibilityPieceKey(channel, piece.digest), piece.bytes);
  const root = plan.pieces[plan.pieces.length - 1]!;
  try {
    await forEachBounded(plan.pieces.slice(0, -1), put);
    await put(root);
  } catch (error) {
    if (!(error instanceof StoreError) || error.kind !== 'integrity') throw error;
    const message = `an index object holds other bytes than its digest (${error.message}); the release names no root`;
    const warning: EligibilityWarning = { code: 'ELIGIBILITY_INDEX_CONFLICT', message };
    return { field: { epoch: plan.field.epoch, unindexed: 'damaged_base' }, warnings: [...plan.warnings, warning] };
  }
  return { field: plan.field, warnings: plan.warnings };
}

/** Create-only, retried once when the store cannot say whether the first attempt was applied. */
async function createOnly(store: Store, key: string, bytes: Uint8Array) {
  try {
    return await store.putCreateOnly(key, bytes, JSON_TYPE);
  } catch (error) {
    if (!(error instanceof StoreError) || error.kind !== 'ambiguous') throw error;
    return store.putCreateOnly(key, bytes, JSON_TYPE);
  }
}

/**
 * A create-only write of one index object. When the key already holds an object, it is read back within the
 * size of these bytes (its size first), so an object of another size, however large, is a conflict found
 * without reading it, and an equal one is success.
 */
async function putPiece(store: Store, key: string, bytes: Uint8Array): Promise<void> {
  const written = await createOnly(store, key, bytes);
  if (written.status === 'created') return;
  const read = await readBounded(store, key, { ceiling: bytes.byteLength, sizeFirst: 'required' });
  // The safeguards of putImmutable stay: a broken create-only answer invalidates the store's capabilities, and
  // any integrity failure is reported, so checks cached before it (live-code.ts) are made again.
  if (read.status === 'missing') {
    invalidateStoreCapabilities(store);
    reportStoreIntegrityFailure(store);
    throw new StoreError('unsupported', `Create-only PUT reported "exists" for ${key}, but the object cannot be read`);
  }
  if (read.status === 'ok' && Buffer.from(bytes).equals(read.bytes)) return;
  reportStoreIntegrityFailure(store);
  throw new StoreError('integrity', `Immutable key ${key} already holds other bytes (${read.status})`);
}

/**
 * A store that cannot give an object's size before its bytes cannot bound an index read: the release then
 * carries no field (every production store can).
 */
const UNSUPPORTED: WrittenEligibility = {
  field: null,
  warnings: [{ code: 'ELIGIBILITY_STORE_UNSUPPORTED', message: 'the store has no size request; no index is written' }],
};

/**
 * Reads a committed record; bytes that are not JSON, or a record missing from the store, are damage of the store:
 * reported as an integrity failure before the error goes on (a store or network failure is not).
 */
async function reportingDamage<T>(store: Store, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const damage = error instanceof SyntaxError || (error instanceof StoreError && error.kind === 'integrity');
    if (damage) reportStoreIntegrityFailure(store);
    throw error;
  }
}

/**
 * A committed content release read by the id a site release names, checked against it: a record of other bytes
 * (another release's, a preview one) is store damage, reported, and never used.
 */
export async function readNamedContent(
  core: Pick<PublisherCore, 'store' | 'readRecord'>,
  key: string,
  id: string,
): Promise<ContentReleaseRecord> {
  const record = await reportingDamage(core.store, () => core.readRecord('content-release', key));
  if (hashesTo(record, id)) return record;
  reportStoreIntegrityFailure(core.store);
  throw new StoreError('integrity', `Record ${key} is not the content release ${id}`);
}

/**
 * The site release a channel ref names, checked against the ref: a record of another site or operation (an
 * attempt that never committed, another release) is store damage, reported, and never built on.
 */
export async function readRefRelease(
  core: Pick<PublisherCore, 'store' | 'readRecord'>,
  key: string,
  ref: Pick<SiteRefRecord, 'site' | 'operation'>,
): Promise<SiteReleaseRecord> {
  const record = await reportingDamage(core.store, () => core.readRecord('site-release', key));
  if (record.site === ref.site && record.operation?.id === ref.operation) return record;
  reportStoreIntegrityFailure(core.store);
  throw new StoreError('integrity', `Record ${key} is not the site release its ref committed`);
}

/** The writers' step over the publisher's store and record reader. */
export function eligibilitySteps(
  core: PublisherCore,
  forEachBounded: ForEachBounded,
  bounds: WalkBounds = CATCH_UP_BOUNDS,
) {
  const { store, site, nowMs, readRecord } = core;
  const readContent = (channel: Channel, id: string) =>
    reportingDamage(store, () => readRecord('content-release', contentEntriesKey(channel, id)));
  const planner = eligibilityPlanner({ store, site, nowMs, bounds, forEachBounded, readContent });

  /**
   * Plans and writes the index of `record` and sets its `eligibility` field (removed when there is none). Its
   * warnings replace the intent's: a rebase builds a new release, and so a new index, from its new parent.
   */
  async function attachEligibility(
    intent: PublishIntent,
    record: SiteReleaseRecord,
    request: { channel: Channel; parent: EligibilityParent | null; content: EligibilityRequest['content'] },
  ): Promise<void> {
    const written = await timings.phase('eligibility', async () => {
      if (!store.head) return UNSUPPORTED;
      const plan = await planner.planEligibility({ ...request, release: record });
      return writeEligibilityPlan(store, request.channel, plan, forEachBounded);
    });
    if (written.field) record.eligibility = written.field;
    else delete record.eligibility;
    if (written.warnings.length) intent.eligibility_warnings = written.warnings;
    else delete intent.eligibility_warnings;
  }

  return { attachEligibility };
}
