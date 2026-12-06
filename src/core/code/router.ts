import { passPublishingGate } from '../sites/storage/publishing-gate.js';
import { requireGrant, requireSiteAccess } from '../grants.js';
import { submitOperation } from '../operations/submit.js';
import { procedure, router } from '../trpc.js';
import { deployCode } from './deploy.js';
import { codeDeployInput, codeDeploySchema, codeOperationSchema, codePrepareInput, codeReleaseInput, codeRollbackInput } from './schemas.js';

export const codeRouter = router({
  /** Copies the site's code from a clean commit into an immutable code release; live and preview are unchanged. */
  prepare: procedure
    .input(codePrepareInput)
    .output(codeOperationSchema)
    .mutation(async ({ ctx, input }) => codeOperationSchema.parse(await submitOperation(ctx, input, 'code.prepare', 'code.prepare'))),
  /** Makes a prepared code release live code; pages stay as they are. */
  release: procedure
    .input(codeReleaseInput)
    .output(codeOperationSchema)
    .mutation(async ({ ctx, input }) => codeOperationSchema.parse(await submitOperation(ctx, input, 'code.release', 'code.release'))),
  /**
   * The production deploy in one call: prepare `rev`, rebuild every page in preview and, for a site with
   * `codeRelease: auto`, release exactly that pair when its checks pass. Runs in the caller to the end.
   */
  deploy: procedure
    .input(codeDeployInput)
    .output(codeDeploySchema)
    .mutation(async ({ ctx, input }) => {
      const site = await requireSiteAccess(ctx, input.site, 'code.prepare');
      await passPublishingGate(ctx.runtime, site.id, 'code.deploy');
      // An automatic release makes code live: only who may release code may deploy such a site. The
      // deploy checks it on the very mode it acts on, and again right before it commits.
      return deployCode(ctx.runtime, site, requireGrant(ctx.grant), input, async () => void (await requireSiteAccess(ctx, input.site, 'code.release')));
    }),
  /** Makes earlier live code live again; pages stay as they are. */
  rollback: procedure
    .input(codeRollbackInput)
    .output(codeOperationSchema)
    .mutation(async ({ ctx, input }) => codeOperationSchema.parse(await submitOperation(ctx, input, 'code.rollback', 'code.release'))),
});
