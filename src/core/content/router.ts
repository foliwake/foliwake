import { requireGrant, requireSiteAccess } from '../grants.js';
import { mayReadCatalog } from '../media/access.js';
import { procedure, router } from '../trpc.js';
import { readChanges } from './changes.js';
import { changesInput, changesSchema, validateInput, validationSchema } from './schemas.js';
import { validateWorkspace } from './validate.js';

export const contentRouter = router({
  validate: procedure
    .input(validateInput)
    .output(validationSchema)
    .query(async ({ ctx, input }) => {
      const site = await requireSiteAccess(ctx, input.site, 'read');
      return validateWorkspace(ctx.runtime, site, mayReadCatalog(requireGrant(ctx.grant), site));
    }),
  changes: procedure
    .input(changesInput)
    .output(changesSchema)
    .query(async ({ ctx, input }) => {
      const site = await requireSiteAccess(ctx, input.site, 'read');
      return readChanges(ctx.runtime, site, { changedOnly: input.changedOnly });
    }),
});
