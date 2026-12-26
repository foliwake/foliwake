// The contract of the cancel of a storage move and of the removal of a site's kept old copy:
// `sites.cancelStorageMove`, `sites.removePreviousStoragePlan`, `sites.removePreviousStorage`, and the
// results of their operations (`site.cancel-storage-move`, `site.remove-old-storage`).
//
// Results hold kinds and counts only: operation rows are readable by every role of the site. Bucket, address
// and folder only in the removal plan, which only the installation's owner reads.
import { z } from 'zod';

import { coreErrorSchema, operationSchemaOf } from '../../operations/schemas.js';
import { clientKey, moveIdSchema } from './move-schemas.js';

const site = z.string().min(1);
const kind = z.enum(['local', 'r2', 's3', 'other']);

export const cancelStorageMoveInput = z.strictObject({
  site,
  move: moveIdSchema,
  /** Accepted for clients that send one; a cancel needs none (it finds its own live operation). */
  idempotencyKey: clientKey.optional(),
});

/** What the operation hands its work: the site, the move row, and the admission it was submitted for. */
export const sideWork = z.strictObject({ site, move: moveIdSchema, attempt: z.number().int().positive() });

export const cancelStorageMoveResultSchema = z.object({
  site: z.string(),
  move: moveIdSchema,
  /** Objects the move had added to the storage it was moving to, deleted. */
  deleted: z.number(),
  /** The move had switched the site's state over (its fence); it points at the site's storage again. */
  bindingRestored: z.boolean(),
  /** Refs of the kept old copy a move back had changed, put back as they were. */
  refsRestored: z.number(),
  /** Refs of the kept old copy changed since by someone else than the move: left as they are. */
  refsLeftChanged: z.number(),
  /**
   * The storage it was moving to did not answer: nothing was deleted there, and what the move copied is still there.
   */
  destinationLeft: z.boolean(),
});
export type CancelStorageMoveResult = z.output<typeof cancelStorageMoveResultSchema>;
export const cancelStorageMoveOperationSchema = operationSchemaOf(cancelStorageMoveResultSchema);

export const removePreviousStoragePlanInput = z.strictObject({ site });

const keysSchema = z.object({ keyId: z.enum(['set', 'missing']), secret: z.enum(['set', 'missing']) });

export const removePreviousStoragePlanSchema = z.object({
  site: z.string(),
  /** The site id the owner types to confirm. */
  confirm: z.string(),
  /** The old copy: the move that left it (`removePreviousStorage.previous`), its kind and where it is. */
  previous: z.object({
    move: moveIdSchema,
    kind,
    endpoint: z.string().optional(),
    bucket: z.string().optional(),
    folder: z.string().optional(),
  }),
  /** What the move copied from it, at its switch. */
  objects: z.number(),
  bytes: z.number(),
  asOf: z.string(),
  /** Whether its key variables are set (null for local disk). */
  keys: keysSchema.nullable(),
  /** Why the removal would be refused now (null: it would be accepted). */
  problem: coreErrorSchema.nullable(),
});
export type RemovePreviousStoragePlan = z.output<typeof removePreviousStoragePlanSchema>;

export const removePreviousStorageInput = z.strictObject({
  site,
  /** The site's id, typed by the owner. */
  confirm: z.string().max(128),
  /** The old copy the plan showed (`plan.previous.move`): another one is never removed in its place. */
  previous: moveIdSchema,
});

export const removePreviousStorageResultSchema = z.object({
  site: z.string(),
  move: moveIdSchema,
  kind,
  /** Objects deleted (a folder on this server's disk: the objects it held). */
  deleted: z.number(),
});
export type RemovePreviousStorageResult = z.output<typeof removePreviousStorageResultSchema>;
export const removePreviousStorageOperationSchema = operationSchemaOf(removePreviousStorageResultSchema);
