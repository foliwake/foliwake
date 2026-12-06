// The contract of a storage move: `sites.moveStoragePlan`, `sites.moveStorage`, `sites.storageMove`,
// `sites.stopStorageMove`, `sites.resumeStorageMove` and the result of a `site.move-storage` operation.
//
// What the fields can hold: kinds, counts, times, states, codes and fixed texts. A move view and an
// operation's result never hold a bucket, endpoint, folder or key name: operation rows are readable by
// every role of the site. Bucket and address only in the plan, which only the installation's owner reads.
import { z } from 'zod';

import { coreErrorSchema, idempotencyKeySchema, operationSchemaOf, warningSchema } from '../../operations/schemas.js';
import { storageTargetSchema } from './schemas.js';

const site = z.string().min(1);
const kind = z.enum(['local', 'r2', 's3', 'other']);
export const moveIdSchema = z.string().regex(/^sm_[0-9a-f]{32}$/);

export const moveStoragePlanInput = z.strictObject({ site, target: storageTargetSchema });

/** A client's retry key: never one of the keys the engine gives a move's operations itself. */
export const clientKey = idempotencyKeySchema.refine((key) => !key.startsWith('move-admit:'), {
  message: "This prefix is the engine's own.",
});

export const moveStorageInput = z.strictObject({
  site,
  target: storageTargetSchema,
  /** The site's id, typed by the owner. */
  confirm: z.string().max(128),
  /** The fingerprint of the storage the plan was made for (`plan.expect.from`). */
  expect: z.strictObject({ from: z.string().max(128) }),
  /** Publishing, previews, rollbacks, code releases and branch previews wait for the whole move. */
  pausePublishing: z.boolean().optional(),
  idempotencyKey: clientKey.optional(),
});

export const storageMoveInput = z.strictObject({ site });
export const stopStorageMoveInput = z.strictObject({ site, move: moveIdSchema });
export const resumeStorageMoveInput = z.strictObject({
  site,
  move: moveIdSchema,
  /** Accepted for clients that send one; a resume needs none (it finds the move's live operation itself). */
  idempotencyKey: clientKey.optional(),
});

/** What the operation hands its work: the site, the move row, and the admission it was submitted for. */
export const moveStorageWork = z.strictObject({ site, move: moveIdSchema, attempt: z.number().int().positive() });

const place = z.object({
  kind,
  endpoint: z.string().optional(),
  bucket: z.string().optional(),
  /** Local disk: the folder on the server. */
  folder: z.string().optional(),
});

export const moveStoragePlanSchema = z.object({
  site: z.string(),
  /** The site id the owner types to confirm. */
  confirm: z.string(),
  expect: z.object({ from: z.string() }),
  from: place,
  to: place,
  objects: z.number(),
  bytes: z.number(),
  /** The listing stopped at its limit: there are more. */
  truncated: z.boolean(),
  includes: z.object({
    live: z.boolean(),
    preview: z.boolean(),
    branchPreviews: z.number(),
    media: z.number(),
    codeReleases: z.number(),
    releases: z.number(),
  }),
  largestObjectBytes: z.number(),
  /** Shown; they do not stop the copy (the switch waits for them). */
  unfinishedOperations: z.number(),
  ontoPrevious: z.boolean(),
  /** An unfinished move of this site (resume it instead). */
  resume: z
    .object({ move: moveIdSchema, copied: z.number(), total: z.number(), failedAt: z.string().nullable() })
    .nullable(),
  warnings: z.array(warningSchema),
  /** Why this move would be refused now (null: it would be accepted, the target check passing). */
  problem: coreErrorSchema.nullable(),
});
export type MoveStoragePlan = z.output<typeof moveStoragePlanSchema>;

export const moveViewSchema = z.object({
  id: moveIdSchema,
  state: z.enum(['running', 'stopping', 'stopped', 'failed', 'finishing', 'done', 'cancelling', 'cancelled']),
  step: z.enum(['copy', 'verify', 'switch', 'caches']),
  from: z.object({ kind }),
  to: z.object({ kind }),
  objects: z.object({ total: z.number().nullable(), copied: z.number(), verified: z.number() }),
  bytes: z.object({ total: z.number().nullable(), copied: z.number() }),
  /** Publishing waits for the whole move (the owner chose it); open again once it ends or stops. */
  pausePublishing: z.boolean(),
  startedAt: z.string(),
  updatedAt: z.string(),
  finishedAt: z.string().optional(),
  switchedAt: z.string().optional(),
  /** The operation working on the move: its run's, or the cancel's while it is cancelled. */
  operation: z.string().nullable(),
  /** Its run is gone (its lease ran out) and nobody settled it yet: shown as failed; Resume settles it. */
  stalled: z.boolean(),
  /** `cancel`: a stopped or failed move before its switch (Move back after it), or a cancel that did not end. */
  can: z.object({ stop: z.boolean(), resume: z.boolean(), cancel: z.boolean() }),
  /** Where live is served from: the old place until the commit. */
  serving: z.enum(['from', 'to']),
  error: z
    .object({ step: z.string(), code: z.string(), message: z.string(), at: z.string(), attempts: z.number() })
    .optional(),
  warnings: z.array(warningSchema).optional(),
});
export type MoveView = z.output<typeof moveViewSchema>;

export const storageMoveSchema = z.object({ site: z.string(), move: moveViewSchema.nullable() });

export const moveStorageResultSchema = z.object({
  site: z.string(),
  move: moveIdSchema,
  from: z.object({ kind }),
  to: z.object({ kind }),
  objects: z.number(),
  bytes: z.number(),
  copied: z.number(),
  alreadyThere: z.number(),
  switchedAt: z.string(),
  resumed: z.boolean(),
  pausedPublishing: z.boolean(),
  caches: z.array(z.object({ target: z.enum(['varnish', 'cloudflare', 'app']), ok: z.boolean() })),
});
export type MoveStorageResult = z.output<typeof moveStorageResultSchema>;

export const moveStorageOperationSchema = operationSchemaOf(moveStorageResultSchema);
