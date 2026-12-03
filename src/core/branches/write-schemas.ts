// The contracts of `branches.update`, `branches.remove` and `branches.bootstrap`: long operations
// (src/core/operations) whose result is the branch outcome below.
//
// Update and remove require `expect`: either the branch's selection as the caller saw it (`sel_…`;
// null: the branch had no preview), or, for deployments, their `sequence`, which refuses the
// request when a newer one already updated or deleted the branch. Bootstrap takes none: it only
// creates the default branch when it does not exist (a create-only write), and is a no-op otherwise.
//
// What the result can hold: branch names, labels, hosts, IDs and codes written by the engine;
// addresses built from the configuration; free text (messages, revisions) scrubbed in write-handlers.ts.
import { z } from 'zod';

import { gitRevision } from '../code/schemas.js';
import { operationResultSchema } from '../operation-result.js';
import { idempotencyKeySchema, operationSchemaOf } from '../operations/schemas.js';
import { codeReleaseId, sequence, siteId, sourceRevision } from '../release-ids.js';

const branchName = z.string().min(1).max(100);
export const selectionId = z.string().regex(/^sel_[0-9a-f]{32}$/);

export const branchExpect = z.union([z.strictObject({ sequence }), z.strictObject({ selection: selectionId.nullable() })]);

export const branchUpdateInput = z.strictObject({
  site: siteId,
  branch: branchName,
  /** Prepare code from this clean commit first, or select code prepared before (its commit: the one it was prepared from, unless named). */
  from: z.union([z.strictObject({ rev: gitRevision }), z.strictObject({ code: codeReleaseId, sourceRevision: sourceRevision.optional() })]),
  expect: branchExpect,
  idempotencyKey: idempotencyKeySchema.optional(),
});

export const branchRemoveInput = z.strictObject({ site: siteId, branch: branchName, expect: branchExpect, idempotencyKey: idempotencyKeySchema.optional() });

export const branchBootstrapInput = z.strictObject({ site: siteId, idempotencyKey: idempotencyKeySchema.optional() });

export const branchResultSchema = z.object({
  branch: z.string(),
  label: z.string().nullable(),
  /** The engine's state: `done`, `noop` or `failed` (with its code), `commit_unknown` until recovery decides. */
  state: z.string(),
  code: z.string().nullable(),
  message: z.string().nullable(),
  generation: z.number().nullable(),
  selection: z.string().nullable(),
  codeRelease: z.string().nullable(),
  sourceRevision: z.string().nullable(),
  /** The readable host name the branch owns, and why it owns none. */
  host: z.string().nullable(),
  hostNote: z.string().nullable(),
  /** Remove: the readable host name it released. */
  releasedHost: z.string().nullable(),
  previewUrl: z.string().nullable(),
  siteBranchUrl: z.string().nullable(),
  /** Update from a commit: the code release prepared first. */
  prepared: operationResultSchema.nullable(),
});

export type BranchResultCore = z.output<typeof branchResultSchema>;

export const branchOperationSchema = operationSchemaOf(branchResultSchema);
