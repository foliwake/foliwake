// The eligibility step of every writer of a site release (design §6.2, §6.3): plan the index from the
// release `parent` names (the same captured base that gives the CAS token), upload its shards and then its
// root create-only, and put the field into the site release record before that record is uploaded. No
// write follows the CAS: pieces of an attempt that never commits are orphans nothing names.
import { type Channel, type StoredPiece, eligibilityPieceKey } from '@foliwake/release-formats/eligibility';
import { putEntryObject } from '@foliwake/versioned-repository/foliwake-records';

import type { PublishIntent } from './db.js';
import {
  type EligibilityParent,
  type EligibilityPlan,
  type EligibilityRequest,
  type EligibilityWarning,
  contentEntriesKey,
  eligibilityPlanner,
} from './eligibility-plan.js';
import { CATCH_UP_BOUNDS, type WalkBounds } from './eligibility-walk.js';
import type { LiveState } from './live-state.js';
import type { PublisherCore } from './publisher-core.js';
import { JSON_TYPE, type SiteReleaseRecord } from './records.js';
import * as timings from '../observability/timings.js';
import { StoreError } from '../store/errors.js';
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

/**
 * A create-only write of one index object. An object already at the key is checked by its size first, so one of
 * another size is a conflict found without reading its bytes; one of the same size is compared by the
 * create-only write's own read-back, which reads no more than these bytes.
 */
async function putPiece(store: Store, key: string, bytes: Uint8Array): Promise<void> {
  const facts = await store.head!(key);
  if (facts.status === 'ok' && facts.size !== bytes.byteLength) {
    throw new StoreError('integrity', `${key} holds ${facts.size} bytes, not ${bytes.byteLength}`);
  }
  await putEntryObject(store, key, bytes, JSON_TYPE);
}

/**
 * A store that cannot give an object's size before its bytes cannot bound an index read: the release then
 * carries no field (every production store can).
 */
const UNSUPPORTED: WrittenEligibility = {
  field: null,
  warnings: [{ code: 'ELIGIBILITY_STORE_UNSUPPORTED', message: 'the store has no size request; no index is written' }],
};

/** The writers' step over the publisher's store and record reader. */
export function eligibilitySteps(
  core: PublisherCore,
  forEachBounded: ForEachBounded,
  bounds: WalkBounds = CATCH_UP_BOUNDS,
) {
  const { store, site, nowMs, readRecord } = core;
  const readContent = (channel: Channel, id: string) => readRecord('content-release', contentEntriesKey(channel, id));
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
