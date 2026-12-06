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
import { acceptMoveStorage } from './move.js';
import { resumeStorageMove, stopStorageMove, storageMove } from './move-control.js';
import {
  moveStorageInput,
  moveStorageOperationSchema,
  moveStoragePlanInput,
  moveStoragePlanSchema,
  moveViewSchema,
  resumeStorageMoveInput,
  stopStorageMoveInput,
  storageMoveInput,
  storageMoveSchema,
} from './move-schemas.js';
import { moveStoragePlan } from './plan.js';
import { cancelStorageMove } from './cancel.js';
import { removePreviousStorage, removePreviousStoragePlan } from './remove-previous.js';
import {
  cancelStorageMoveInput,
  cancelStorageMoveOperationSchema,
  removePreviousStorageInput,
  removePreviousStorageOperationSchema,
  removePreviousStoragePlanInput,
  removePreviousStoragePlanSchema,
} from './side-schemas.js';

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
  /**
   * What a move of the site's storage to `target` would copy, where from and where to, and why it would be
   * refused now (the installation's owner only). Reads only.
   */
  moveStoragePlan: procedure
    .input(moveStoragePlanInput)
    .output(moveStoragePlanSchema)
    .query(({ ctx, input }) => moveStoragePlan(ctx, input)),
  /**
   * Moves the site's storage to `target`: copies every file, checks each one, switches the site over and
   * refreshes its caches; the old storage is kept (the installation's owner only, `confirm` the site id,
   * `expect.from` the plan's). Publishing goes on during the copy unless `pausePublishing`. Answers the
   * operation; `sites.storageMove` and `operations.wait` follow it.
   */
  moveStorage: procedure
    .input(moveStorageInput)
    .output(moveStorageOperationSchema)
    .mutation(async ({ ctx, input }) => moveStorageOperationSchema.parse(await acceptMoveStorage(ctx, input))),
  /** The site's unfinished storage move, else its last one, in kinds and numbers (the site's admins). */
  storageMove: procedure
    .input(storageMoveInput)
    .output(storageMoveSchema)
    .query(({ ctx, input }) => storageMove(ctx, input.site)),
  /** Stops the running move between files, before its switch (the installation's owner only). */
  stopStorageMove: procedure
    .input(stopStorageMoveInput)
    .output(moveViewSchema)
    .mutation(({ ctx, input }) => stopStorageMove(ctx, input)),
  /** Runs a stopped or failed move again from where it was (the installation's owner only). */
  resumeStorageMove: procedure
    .input(resumeStorageMoveInput)
    .output(moveStorageOperationSchema)
    .mutation(async ({ ctx, input }) => moveStorageOperationSchema.parse(await resumeStorageMove(ctx, input))),
  /**
   * Cancels a stopped or failed move before its switch (the installation's owner only): what it copied to
   * the new storage is deleted, the site keeps its storage. After the switch, move back instead.
   */
  cancelStorageMove: procedure
    .input(cancelStorageMoveInput)
    .output(cancelStorageMoveOperationSchema)
    .mutation(async ({ ctx, input }) => cancelStorageMoveOperationSchema.parse(await cancelStorageMove(ctx, input))),
  /** The old copy a move kept, what removing it would delete, and why it would be refused (the owner only). */
  removePreviousStoragePlan: procedure
    .input(removePreviousStoragePlanInput)
    .output(removePreviousStoragePlanSchema)
    .query(({ ctx, input }) => removePreviousStoragePlan(ctx, input)),
  /**
   * Deletes the old copy a move kept, every file of it (the installation's owner only, `confirm` the site id,
   * `previous` the plan's). Its storage must still hold only this site's old copy.
   */
  removePreviousStorage: procedure
    .input(removePreviousStorageInput)
    .output(removePreviousStorageOperationSchema)
    .mutation(async ({ ctx, input }) => {
      return removePreviousStorageOperationSchema.parse(await removePreviousStorage(ctx, input));
    }),
};
