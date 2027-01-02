// `channels.withdraw` and what is read before it (docs/contracts/releases-delivery.md §3.10): versions of a lookup that
// live answers no more, or again. It concerns a whole collection, so a key that may only work on pages is refused.
import { isLookupVersionId, LOOKUP_LIMITS, type LookupVersionId } from '@foliwake/release-formats/lookups';
import { z } from 'zod';

import { withdrawalPlan } from '../../operations/lookup-withdrawal.js';
import { openStoreToRead } from '../../store/index.js';
import { requireSiteAccess } from '../grants.js';
import type { Handler } from '../operations/executor.js';
import { idempotencyKeySchema } from '../operations/schemas.js';
import { submitOperation } from '../operations/submit.js';
import { siteId, siteReleaseId } from '../release-ids.js';
import { credentialedSite } from '../sites/settings.js';
import type { CoreContext } from '../trpc.js';
import { collectionName } from './collections.js';
import { requireDetailKey } from './detail-rights.js';
import { publisherWork } from './publisher-work.js';

const versionList = z
  .array(z.string().refine((id) => isLookupVersionId(id), 'A version is cp_ and 64 hex digits.'))
  .min(1)
  .max(LOOKUP_LIMITS.versions);

/**
 * `channels.withdrawChanges`: the versions that a withdrawal of `versions`, of every version with `field`, or of all
 * of them (neither given) would change; with `undo`, the withdrawn ones it would answer again.
 */
export const withdrawChangesInput = z
  .strictObject({
    site: siteId,
    collection: collectionName,
    versions: versionList.optional(),
    field: z.string().min(1).max(200).optional(),
    undo: z.boolean().optional(),
  })
  .refine((input) => input.versions === undefined || input.field === undefined, {
    message: 'Give versions or a field, not both.',
  });

export const withdrawChangesSchema = z.object({
  /** The live release it was read from: the `expect.live` of the withdrawal. */
  live: z.string(),
  collection: z.string(),
  /** The address of the lookup, without `.json`. */
  target: z.string(),
  versions: z.array(
    z.object({
      version: z.string(),
      liveFrom: z.string(),
      withdrawnAt: z.string().nullable(),
      /** Null: its stored object cannot be read. */
      records: z.number().int().nonnegative().nullable(),
      isCurrent: z.boolean(),
    }),
  ),
});

/** `channels.withdraw`: exactly these versions. Refused when live is another release than `expect.live`. */
export const withdrawInput = z.strictObject({
  site: siteId,
  collection: collectionName,
  versions: versionList,
  undo: z.boolean().optional(),
  expect: z.strictObject({ live: siteReleaseId }),
  idempotencyKey: idempotencyKeySchema.optional(),
});

export async function readWithdrawChanges(ctx: CoreContext, input: z.output<typeof withdrawChangesInput>) {
  const site = await requireSiteAccess(ctx, input.site, 'read');
  const { store } = await credentialedSite(ctx.runtime, site.id);
  const { collection, field, undo = false } = input;
  const versions = input.versions as LookupVersionId[] | undefined;
  return withdrawalPlan(openStoreToRead(store), { collection, versions, field, undo });
}

export function submitWithdraw(ctx: CoreContext, input: z.output<typeof withdrawInput>) {
  requireDetailKey(ctx);
  return submitOperation(ctx, input, 'withdraw', 'publish.live');
}

export const withdrawHandler: Handler = (work) => {
  const { collection, versions, undo = false, expect } = withdrawInput.parse(work.input);
  const request = { collection, versions, undo, expectLive: expect.live, requestedBy: work.principal };
  return publisherWork(work, (publisher) => publisher.withdraw(request));
};
