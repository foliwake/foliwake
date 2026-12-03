import { requireSiteAccess } from '../grants.js';
import { submitOperation } from '../operations/submit.js';
import { procedure, router } from '../trpc.js';
import { listBranches, readBranchHistory } from './read-branches.js';
import { branchHistoryInput, branchHistorySchema, branchListInput, branchListSchema } from './schemas.js';
import { branchBootstrapInput, branchOperationSchema, branchRemoveInput, branchUpdateInput } from './write-schemas.js';

export const branchesRouter = router({
  list: procedure
    .input(branchListInput)
    .output(branchListSchema)
    .query(async ({ ctx, input }) => {
      const site = await requireSiteAccess(ctx, input.site, 'read');
      return listBranches(ctx.runtime, site);
    }),
  history: procedure
    .input(branchHistoryInput)
    .output(branchHistorySchema)
    .query(async ({ ctx, input }) => {
      const site = await requireSiteAccess(ctx, input.site, 'read');
      return readBranchHistory(ctx.runtime, site, input.branch);
    }),
  /** Shows code in a branch preview: prepared from a commit first, or prepared before. Live is unchanged. */
  update: procedure
    .input(branchUpdateInput)
    .output(branchOperationSchema)
    .mutation(async ({ ctx, input }) => branchOperationSchema.parse(await submitOperation(ctx, input, 'branches.update', 'branches.write'))),
  /** Stops serving a branch preview; its code and history stay. */
  remove: procedure
    .input(branchRemoveInput)
    .output(branchOperationSchema)
    .mutation(async ({ ctx, input }) => branchOperationSchema.parse(await submitOperation(ctx, input, 'branches.remove', 'branches.write'))),
  /** Once: seeds the default branch preview from live code. */
  bootstrap: procedure
    .input(branchBootstrapInput)
    .output(branchOperationSchema)
    .mutation(async ({ ctx, input }) => branchOperationSchema.parse(await submitOperation(ctx, input, 'branches.bootstrap', 'branches.write'))),
});
