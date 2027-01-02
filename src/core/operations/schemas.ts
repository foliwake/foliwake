// The contract of a long operation and of `operations.*`. Every accepted long
// mutation is one row of this shape; each kind has its own JSON result.
//
// What the fields can hold: written by core, safe by construction: IDs, kinds,
// states, stages, timestamps, codes. Free text (messages, delivery reasons) is
// fixed by core or scrubbed before it is stored. A result is checked against its
// kind's own schema before it is stored, so what is stored may leave.
import { z } from 'zod';

/**
 * The kinds of long operations core runs. A kind is added with its handler; `code.deploy` has none:
 * it runs in its caller to the end and records itself in the table (src/core/code/deploy-operation.ts).
 */
export const OPERATION_KINDS = [
  'sync',
  'unpublish',
  'withdraw',
  'unpreview',
  'rollback',
  'create',
  'preview',
  'publish',
  'code.prepare',
  'code.release',
  'code.rollback',
  'code.deploy',
  'branches.update',
  'branches.remove',
  'branches.bootstrap',
  'site.reset-storage',
  'site.move-storage',
  'site.cancel-storage-move',
  'site.remove-old-storage',
] as const;

export const operationKindSchema = z.enum(OPERATION_KINDS);
export type OperationKind = z.output<typeof operationKindSchema>;

export const OPERATION_STATES = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'unknown'] as const;
export type OperationState = (typeof OPERATION_STATES)[number];
export const FINISHED_STATES: ReadonlySet<OperationState> = new Set(['succeeded', 'failed', 'cancelled']);

export const coreErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  category: z.enum([
    'invalid',
    'refused',
    'not_found',
    'unauthorized',
    'forbidden',
    'conflict',
    'busy',
    'unavailable',
    'internal',
  ]),
  retryable: z.boolean(),
  fields: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
});

/** `pending` without a reason: the executor still waits for it; with one: it stopped waiting, recovery retries it. */
export const deliverySchema = z.object({
  state: z.enum(['not_required', 'pending', 'done', 'failed', 'unknown']),
  reason: z.string().optional(),
});
export type Delivery = z.output<typeof deliverySchema>;

export const warningSchema = z.object({ code: z.string(), message: z.string() });
export type Warning = z.output<typeof warningSchema>;

/** `skipped`: not meant to run (a disabled source); `cancelled`: meant to run, stopped by a cancel request before it changed anything. */
export const stepSchema = z.object({
  name: z.string(),
  state: z.enum(['pending', 'running', 'succeeded', 'failed', 'skipped', 'cancelled']),
});
export type Step = z.output<typeof stepSchema>;

/** An operation with the result of its kind (`result` is the kind's own schema). */
export function operationSchemaOf<R extends z.ZodType>(result: R) {
  return z.object({
    id: z.string(),
    kind: operationKindSchema,
    org: z.string(),
    site: z.string(),
    state: z.enum(OPERATION_STATES),
    stage: z.string().optional(),
    steps: z.array(stepSchema).optional(),
    /**
     * A hint: its claim ran out, so it seems to have stopped. Not a proof: its worker may be paused, or the clocks
     * differ. `operations.recover` decides under the site's locks, and leaves a worker that holds one alone.
     */
    abandoned: z.literal(true).optional(),
    cancellable: z.boolean(),
    cancelRequested: z.boolean(),
    delivery: deliverySchema.optional(),
    result: result.optional(),
    warnings: z.array(warningSchema).optional(),
    error: coreErrorSchema.optional(),
    startedAt: z.string(),
    finishedAt: z.string().optional(),
    /**
     * When the lists of this old operation were removed. Everything else is as it was: `removedCounts` says how many
     * entries each list had, also none, and an operation without a result never had one.
     */
    detailsRemovedAt: z.string().optional(),
    /** Its trace, recorded only while traces are exported; `url` when FOLIWAKE_TRACE_URL_TEMPLATE is set. */
    trace: z.object({ id: z.string(), url: z.string().optional() }).optional(),
  });
}

/** Any kind: the result was checked against its kind's schema when it was stored. */
export const operationSchema = operationSchemaOf(z.unknown());
export type Operation = z.output<typeof operationSchema>;

const site = z.string().min(1);
const operationId = z.string().regex(/^co_[0-9a-f]{32}$/);

export const operationGetInput = z.strictObject({ site, id: operationId });
export const operationListInput = z.strictObject({ site, limit: z.number().int().min(1).max(200).optional() });
export const operationCancelInput = operationGetInput;

/** `commit`: until committed or finished (for kinds without a commit, finished). `delivery`: also until the cache refresh ended. */
export const operationWaitInput = z.strictObject({
  site,
  id: operationId,
  until: z.enum(['commit', 'delivery']),
  timeoutMs: z
    .number()
    .int()
    .min(0)
    .max(24 * 60 * 60 * 1000),
});

/** A caller's retry key: the same key and request give the same operation. */
export const idempotencyKeySchema = z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/);

export const operationListSchema = z.object({ site: z.string(), operations: z.array(operationSchema) });
