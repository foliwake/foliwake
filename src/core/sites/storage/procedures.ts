// The storage procedures of `sites.*`, spread into the sites router.
import { procedure } from '../../trpc.js';
import { checkStorage } from './check.js';
import { checkStorageTarget } from './check-target.js';
import {
  checkStorageInput,
  checkStorageSchema,
  checkStorageTargetInput,
  checkStorageTargetSchema,
  storageSummaryInput,
  storageSummarySchema,
} from './schemas.js';
import { storageSummary } from './summary.js';

export const storageProcedures = {
  /**
   * Where the site's releases are kept, how much they are, the last check and whether they can be moved now
   * (organisation admins: kind, usage and last check; the installation's owner also the bucket and key names).
   */
  storageSummary: procedure
    .input(storageSummaryInput)
    .output(storageSummarySchema)
    .query(({ ctx, input }) => storageSummary(ctx, input.site)),
  /**
   * Checks the site's own storage now: keys, reach, list, write, read, conditional writes, delete of its own
   * test files; counts its objects (the installation's owner only). Writes test files under `_probe/`.
   */
  checkStorage: procedure
    .input(checkStorageInput)
    .output(checkStorageSchema)
    .mutation(({ ctx, input }) => checkStorage(ctx, input.site)),
  /**
   * Checks storage the site could move to, step by step, with the keys the site would use there (the
   * installation's owner only). A key variable that is not set stops it before any request. Never creates
   * a bucket; writes and deletes only test files under `_probe/`.
   */
  checkStorageTarget: procedure
    .input(checkStorageTargetInput)
    .output(checkStorageTargetSchema)
    .mutation(({ ctx, input }) => checkStorageTarget(ctx, input)),
};
