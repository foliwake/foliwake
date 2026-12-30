import { z } from 'zod';

import { refusal } from '../errors.js';
import { requireSiteAccess } from '../grants.js';
import type { Action } from '../permissions.js';
import { procedure, router } from '../trpc.js';
import { requireOwner } from '../sites/reset-storage.js';
import { recoverSite } from './recover.js';
import {
  operationCancelInput,
  operationGetInput,
  operationListInput,
  operationListSchema,
  operationSchema,
  operationWaitInput,
} from './schemas.js';
import { shownOperation } from './shown.js';
import { type OperationTable, openOperationTable } from './table.js';
import { waitFor } from './wait.js';

type Ctx = Parameters<typeof requireSiteAccess>[0];

/** The site's table, for one call; the site is checked against the grant first. */
async function withTable<T>(
  ctx: Ctx,
  siteId: string,
  action: Action,
  fn: (table: OperationTable) => T | Promise<T>,
): Promise<T> {
  await requireSiteAccess(ctx, siteId, action);
  const table = await openOperationTable((await ctx.runtime.siteSettings(siteId)).dbPath);
  try {
    return await fn(table);
  } finally {
    table.close();
  }
}

const unknown = () => refusal('OPERATION_UNKNOWN', 'not_found', 'This site has no such operation.');

/** Kinds only the installation's owner starts, and so stops: the action each needs. */
const OWNER_ONLY_KINDS = {
  'site.reset-storage': 'site.reset-storage',
  'site.move-storage': 'site.move-storage',
  'site.cancel-storage-move': 'site.move-storage',
  'site.remove-old-storage': 'site.move-storage',
} as const;

const recoverInput = z.strictObject({
  site: z.string().min(1),
  waitMs: z
    .number()
    .int()
    .min(0)
    .max(60 * 60 * 1000)
    .nullable(),
  /**
   * The interrupted writes of live a person confirmed: `operation_id`s of `sites.status`, none allowed. When another
   * one is open, the call is refused (`RECOVERY_NOT_CONFIRMED`) and nothing is touched. Absent: every open one may
   * be resolved, and so may go live.
   */
  liveWrites: z
    .array(z.string().regex(/^op_[0-9a-f]{32}$/))
    .max(1000)
    .optional(),
});

const cacheRefresh = z.object({
  state: z.enum(['done', 'pending']),
  processed: z.number(),
  notRequired: z.number(),
  pending: z.number(),
  held: z.number(),
  reason: z.string().nullable(),
  timeoutMs: z.number(),
});

export const recoverySchema = z.object({
  site: z.string(),
  operations: z.array(operationSchema),
  engine: z.object({
    interrupted: z.number(),
    branches: z.number(),
    blockWarnings: z.array(
      z.object({ code: z.string(), block: z.string(), pages: z.array(z.string()), message: z.string() }),
    ),
    cacheRefresh,
    live: z.object({ generation: z.number(), siteRelease: z.string() }).nullable(),
    pendingInvalidations: z.number(),
  }),
});

export type Recovery = z.output<typeof recoverySchema>;

export const operationsRouter = router({
  get: procedure
    .input(operationGetInput)
    .output(operationSchema)
    .query(({ ctx, input }) =>
      withTable(ctx, input.site, 'read', (table) => {
        const row = table.get(input.site, input.id);
        return row ? shownOperation(row) : Promise.reject(unknown());
      }),
    ),
  list: procedure
    .input(operationListInput)
    .output(operationListSchema)
    .query(({ ctx, input }) =>
      withTable(ctx, input.site, 'read', (table) => ({
        site: input.site,
        operations: table.list(input.site, input.limit ?? 50).map((row) => shownOperation(row)),
      })),
    ),
  /**
   * Records the request; the work stops when it can. A queued operation is cancelled at once. A storage
   * reset or move (and a move's cancel, or the removal of its old copy) is the installation owner's: only the
   * owner stops it.
   */
  cancel: procedure
    .input(operationCancelInput)
    .output(operationSchema)
    .mutation(({ ctx, input }) =>
      withTable(ctx, input.site, 'preview', async (table) => {
        const row = table.get(input.site, input.id);
        if (!row) throw unknown();
        const ownerAction = OWNER_ONLY_KINDS[row.operation.kind as keyof typeof OWNER_ONLY_KINDS];
        if (ownerAction) await requireOwner(ctx, input.site, ownerAction);
        return table.requestCancel(input.site, input.id, new Date())?.operation ?? Promise.reject(unknown());
      }),
    ),
  wait: procedure
    .input(operationWaitInput)
    .output(operationSchema)
    .query(({ ctx, input }) => withTable(ctx, input.site, 'read', (table) => waitFor(table, input))),
  /** `waitMs`: also wait this long for pending cache refreshes; null: run the due ones only. */
  recover: procedure
    .input(recoverInput)
    .output(recoverySchema)
    .mutation(async ({ ctx, input }) =>
      recoverSite(ctx.runtime, await requireSiteAccess(ctx, input.site, 'preview'), {
        waitMs: input.waitMs,
        liveWrites: input.liveWrites,
      }),
    ),
});
