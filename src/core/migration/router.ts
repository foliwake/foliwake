import { requireGrant, requireSiteAccess } from '../grants.js';
import { operationResultSchema } from '../operation-result.js';
import { procedure, router } from '../trpc.js';
import { commitMigration, prepareMigration } from './run.js';
import { migrationCommitInput, migrationPrepareInput } from './schemas.js';

export const migrationRouter = router({
  prepare: procedure
    .input(migrationPrepareInput)
    .output(operationResultSchema)
    .mutation(async ({ ctx, input }) => {
      const site = await requireSiteAccess(ctx, input.site, 'code.prepare');
      return prepareMigration(ctx.runtime, site, requireGrant(ctx.grant), input);
    }),
  commit: procedure
    .input(migrationCommitInput)
    .output(operationResultSchema)
    .mutation(async ({ ctx, input }) => {
      const site = await requireSiteAccess(ctx, input.site, 'code.release');
      return commitMigration(ctx.runtime, site, requireGrant(ctx.grant), input);
    }),
});
