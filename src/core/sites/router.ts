import { requireGrant, requireSiteAccess } from '../grants.js';
import { procedure, router } from '../trpc.js';
import { readSiteAccess, siteAccessInput, siteAccessSchema } from './access.js';
import { adoptSite, siteAdoptInput, siteAdoptSchema } from './adopt.js';
import { createSite } from './create.js';
import { deleteSite } from './delete.js';
import { siteDeleteInput, siteDeleteSchema } from './delete-schema.js';
import { siteCreateInput, siteCreateOperationSchema } from './create-schema.js';
import { getSiteEntry, siteHistory, updateSiteEntry } from './entries.js';
import { siteEntrySchema, siteGetInput, siteHistoryInput, siteHistorySchema, siteUpdateInput, siteUpdateSchema } from './entry-schema.js';
import { siteListSchema } from './list-schema.js';
import { listSites } from './read-list.js';
import { showPreviewToken, sitePreviewTokenInput, sitePreviewTokenSchema } from './preview-token.js';
import { acceptResetStorage, planResetStorage, requireOwner } from './reset-storage.js';
import { resetStorageInput, resetStorageOperationSchema, resetStoragePlanInput, resetStoragePlanSchema } from './reset-storage-schema.js';
import { readSiteStatus } from './read-status.js';
import { siteStatusInput, siteStatusSchema } from './status-schema.js';
import { storageGraph } from './storage-graph.js';
import { storageGraphInput, storageGraphSchema } from './storage-graph-schema.js';
import { storageProcedures } from './storage/procedures.js';

export const sitesRouter = router({
  ...storageProcedures,
  /** Registers a new site in the caller's organisation and makes it (admin only). Answers the operation; `operations.wait` follows it. */
  create: procedure
    .input(siteCreateInput)
    .output(siteCreateOperationSchema)
    .mutation(async ({ ctx, input }) => siteCreateOperationSchema.parse(await createSite(ctx, input))),
  list: procedure.output(siteListSchema).query(({ ctx }) => listSites(ctx.runtime, requireGrant(ctx.grant))),
  status: procedure
    .input(siteStatusInput)
    .output(siteStatusSchema)
    .query(async ({ ctx, input }) => {
      const site = await requireSiteAccess(ctx, input.site, 'read');
      return readSiteStatus(ctx.runtime, site, { operations: input.operations ?? 'all' });
    }),
  /**
   * What up to five pages use in storage, whether it is there and why it is kept (admins only). Metadata only:
   * bounded in checks, bytes and time, one at a time per site, and an honest partial answer when a limit ends it.
   */
  storageGraph: procedure
    .input(storageGraphInput)
    .output(storageGraphSchema)
    .query(({ ctx, input, signal }) => storageGraph(ctx, input, signal)),
  /** Binds the site's existing bucket and state to its configuration; publishes nothing. */
  adopt: procedure
    .input(siteAdoptInput)
    .output(siteAdoptSchema)
    .mutation(async ({ ctx, input }) => adoptSite(ctx.runtime, await requireSiteAccess(ctx, input.site, 'site.admin'), requireGrant(ctx.grant).principal)),
  // The stored settings of a site: organisation admins and the installation.
  get: procedure
    .input(siteGetInput)
    .output(siteEntrySchema)
    .query(async ({ ctx, input }) => {
      await requireSiteAccess(ctx, input.site, 'site.admin');
      return getSiteEntry(ctx.runtime, requireGrant(ctx.grant), input.site);
    }),
  update: procedure
    .input(siteUpdateInput)
    .output(siteUpdateSchema)
    .mutation(async ({ ctx, input }) => {
      const site = await requireSiteAccess(ctx, input.site, 'site.admin');
      return updateSiteEntry(ctx.runtime, requireGrant(ctx.grant), site, input);
    }),
  /** What a reset of the site's storage would lose and do (the installation's owner only); changes nothing. */
  resetStoragePlan: procedure
    .input(resetStoragePlanInput)
    .output(resetStoragePlanSchema)
    .query(async ({ ctx, input }) => planResetStorage(ctx.runtime, await requireOwner(ctx, input.site))),
  /**
   * Recreates the site's storage: archives its state, deletes its objects in its own bucket, binds both
   * again, prepares its code and syncs its sources; publishes nothing (the installation's owner only,
   * `confirm` the site id). Answers the operation; `operations.wait` follows it.
   */
  resetStorage: procedure
    .input(resetStorageInput)
    .output(resetStorageOperationSchema)
    .mutation(async ({ ctx, input }) => resetStorageOperationSchema.parse(await acceptResetStorage(ctx, input))),
  /**
   * Removes the site from this server (admins of its organisation): refused while it works, has live pages
   * (unless `force`) or memberships, invitations or CI keys name it. Its folders are set aside, its bucket kept.
   */
  delete: procedure
    .input(siteDeleteInput)
    .output(siteDeleteSchema)
    .mutation(({ ctx, input }) => deleteSite(ctx, input)),
  /** The site's preview token, shown to its admins; each answer is written to the audit (never the value). */
  /** What the caller may do on the site, by the role table: for showing an action disabled with its reason. */
  access: procedure
    .input(siteAccessInput)
    .output(siteAccessSchema)
    .query(({ ctx, input }) => readSiteAccess(ctx, input)),
  previewToken: procedure
    .input(sitePreviewTokenInput)
    .output(sitePreviewTokenSchema)
    .mutation(({ ctx, input }) => showPreviewToken(ctx, input)),
  history: procedure
    .input(siteHistoryInput)
    .output(siteHistorySchema)
    .query(async ({ ctx, input }) => {
      await requireSiteAccess(ctx, input.site, 'site.admin');
      return siteHistory(ctx.runtime, input);
    }),
});
