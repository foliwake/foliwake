// The contract of `sites.storageSummary`, `sites.checkStorage` and `sites.checkStorageTarget`: where a site's
// releases are kept, a check of that storage, and a check of storage it could move to.
//
// What the fields can hold: kinds, counts, times, fixed texts, HTTP statuses and S3 error codes; the names
// of key variables (never their values). Bucket, endpoint, region, account ID and folder only in answers
// to the installation's owner (`details: 'shown'`, the target check).
import { z } from 'zod';

import { PROBE_STEPS } from '../../../operations/storage-move/target-check.js';
import { coreErrorSchema } from '../../operations/schemas.js';

const site = z.string().min(1);
const kind = z.enum(['local', 'r2', 's3', 'other']);
const envName = z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/);
const bucket = z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/);
const region = z.string().regex(/^[a-z0-9-]{1,32}$/);
const keys = { bucket, keyIdEnv: envName, secretEnv: envName };

/**
 * Storage a site could move to: a kind and its fields; key variables by name. `previous`: the site's kept
 * old copy (Move back), with the place and key variables its last move recorded.
 */
export const storageTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('local') }),
  z.strictObject({ kind: z.literal('r2'), accountId: z.string().regex(/^[0-9a-f]{32}$/), ...keys }),
  z.strictObject({ kind: z.literal('s3'), region, ...keys }),
  z.strictObject({ kind: z.literal('other'), endpoint: z.string().url().max(300), region, ...keys }),
  z.strictObject({ kind: z.literal('previous') }),
]);

export const storageSummaryInput = z.strictObject({ site });
export const checkStorageInput = z.strictObject({ site });
export const checkStorageTargetInput = z.strictObject({ site, target: storageTargetSchema });

const setOrMissing = z.enum(['set', 'missing']);

const usageSchema = z.object({
  objects: z.number(),
  bytes: z.number(),
  /** The count stopped at its limit: there are more. */
  truncated: z.boolean(),
  countedAt: z.string(),
});

const lastCheckSchema = z.object({
  at: z.string(),
  read: z.boolean(),
  write: z.boolean(),
  by: z.enum(['manual', 'move']),
});

/**
 * The old copy a move kept (the place it left), as it was at the move's switch: `objects` and `bytes` are
 * what the move copied from it. Bucket and folder only for the installation's owner; `keys` null for local
 * disk and when details are hidden. `removing`: its removal started and has not ended.
 */
const previousSchema = z.object({
  move: z.string(),
  kind,
  state: z.enum(['kept', 'removing']),
  bucket: z.string().optional(),
  folder: z.string().optional(),
  objects: z.number(),
  bytes: z.number(),
  asOf: z.string(),
  keys: z.object({ keyId: setOrMissing, secret: setOrMissing }).nullable(),
});
export type PreviousCopy = z.output<typeof previousSchema>;

export const storageSummarySchema = z.object({
  site: z.string(),
  kind,
  /** `hidden`: an organisation admin without the installation's authority sees kind, usage and last check. */
  details: z.enum(['shown', 'hidden']),
  endpoint: z.string().optional(),
  bucket: z.string().optional(),
  region: z.string().optional(),
  accountId: z.string().optional(),
  /** Local disk: the site's storage folder on the server. */
  folder: z.string().optional(),
  keyIdEnv: z.string().optional(),
  secretEnv: z.string().optional(),
  /** Whether the key variables are set; null for local disk (no keys), and when details are hidden. */
  keys: z.object({ keyId: setOrMissing, secret: setOrMissing }).nullable(),
  /** Local disk: counted now. S3: the last count (`sites.checkStorage`); null until one ran. */
  usage: usageSchema.nullable(),
  freeBytes: z.number().optional(),
  lastCheck: lastCheckSchema.nullable(),
  previous: previousSchema.nullable(),
  canMove: z.boolean(),
  /** Why the storage cannot be moved now, when `canMove` is false. */
  moveUnavailable: coreErrorSchema.optional(),
});
export type StorageSummary = z.output<typeof storageSummarySchema>;

const stepSchema = z.object({
  id: z.enum(PROBE_STEPS),
  /** null: not run (an earlier step stopped the check), or not needed yet. */
  ok: z.boolean().nullable(),
  message: z.string().optional(),
  /** What failed, as a stable code (for example STORAGE_TARGET_NOT_EMPTY). */
  code: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]+$/)
    .optional(),
  /** `env`: which variable is not set. */
  variable: z.enum(['keyIdEnv', 'secretEnv']).optional(),
  /** The provider's answer: HTTP status and S3 error code only, never its text. */
  provider: z
    .object({
      status: z.number(),
      code: z
        .string()
        .regex(/^[A-Za-z0-9.]{1,64}$/)
        .nullable(),
    })
    .optional(),
});

const checkFields = {
  ok: z.boolean(),
  kind,
  steps: z.array(stepSchema),
  /** Test keys (`_probe/…`) that could not be proven deleted. */
  leftover: z.array(z.string()).optional(),
  checkedAt: z.string(),
};

export const checkStorageTargetSchema = z.object({
  ...checkFields,
  /** As resolved for the target (null for local disk). */
  endpoint: z.string().nullable(),
  region: z.string().nullable(),
  /** The bucket is this site's own earlier copy: a move goes on from it. */
  ownCopy: z.boolean(),
  /** Local disk: free bytes and the site's bytes now. */
  free: z.number().optional(),
  needed: z.number().optional(),
  /** The NAME of the key-ID variable checked with (null for local disk). */
  checkedWith: z.string().nullable(),
});
export type CheckStorageTargetResult = z.output<typeof checkStorageTargetSchema>;

export const checkStorageSchema = z.object({
  ...checkFields,
  /** The count made with the check; null when the storage could not be listed. */
  usage: usageSchema.nullable(),
});
export type CheckStorageResult = z.output<typeof checkStorageSchema>;
