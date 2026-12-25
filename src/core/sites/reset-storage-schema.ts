// The contract of `sites.resetStoragePlan` and `sites.resetStorage`: what a reset of a site's storage would lose, and the reset as a long operation.
//
// What the fields can hold: IDs, counts, states and step names written by the engine; the archive
// folder's name (`reset-<time>-<random>`, never its path); `sourceRevision` as recorded with live code
// (`git:<sha>`, scrubbed); `prefix` is the key prefix inside the site's own bucket, never the bucket.
import { z } from 'zod';

import { RESET_STEPS } from '../../operations/storage-reset.js';
import { gitRevision } from '../code/schemas.js';
import { coreErrorSchema, idempotencyKeySchema, operationSchemaOf } from '../operations/schemas.js';

const site = z.string().min(1);
const step = z.enum(RESET_STEPS);

export const resetStoragePlanInput = z.strictObject({ site });

export const resetStorageInput = z.strictObject({
  site,
  /** The site id typed again by the owner; anything else is refused and nothing is changed. */
  confirm: z.string().max(128),
  /** The commit to prepare again (default: the commit live code came from, else the checkout's HEAD). */
  rev: gitRevision.optional(),
  /** true: a working-folder source gets a snapshot that validates the folder (the CLI); as `sources.sync`. */
  allowWorkingFolder: z.boolean().optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
});

/** What the operation keeps as its input (the confirmation was checked before it was accepted). */
export const resetStorageWork = z.strictObject({ site, rev: gitRevision.optional(), allowWorkingFolder: z.boolean().optional() });
export type ResetStorageWork = z.output<typeof resetStorageWork>;

const head = z.object({ siteRelease: z.string(), generation: z.number().nullable(), codeRelease: z.string().nullable(), sourceRevision: z.string().nullable() });

export const resetStoragePlanSchema = z.object({
  site: z.string(),
  /** What the owner types to confirm: the site id. */
  confirm: z.string(),
  /** Lost: the live and preview releases. */
  live: head.nullable(),
  preview: head.nullable(),
  /** Lost from the state (archived, not deleted): release history and the page journal. Null: no state database. */
  history: z.object({ publisherOperations: z.number(), committedReleases: z.number(), branchOperations: z.number(), pageJournal: z.number() }).nullable(),
  /** Deleted: the site's objects under `prefix` in its own bucket. Null when they could not be counted (`storageProblem`). */
  storage: z.object({ kind: z.enum(['local', 's3']), prefix: z.string(), objects: z.number(), bytes: z.number(), truncated: z.boolean() }).nullable(),
  /** Why the storage could not be counted, or why it is not reset (`RESET_STORAGE_CATALOG`: it holds a media catalog). */
  storageProblem: coreErrorSchema.nullable(),
  /** Operations of the site still queued or running: a reset waits until there are none. */
  unfinishedOperations: z.number(),
  /** What the reset prepares again: this commit (`from: live`, `input`) or the checkout's HEAD (`rev: null`). */
  code: z.object({ rev: z.string().nullable(), from: z.enum(['live', 'head', 'input', 'earlier-reset']) }),
  /** The enabled sources the reset syncs again. */
  sources: z.array(z.string()),
  steps: z.array(step),
  /** An earlier reset that stopped: the next one goes on after these steps. */
  resume: z.object({ done: z.array(step), startedAt: z.string(), archive: z.string() }).nullable(),
});
export type ResetStoragePlan = z.output<typeof resetStoragePlanSchema>;

const finished = z.object({ operation: z.string().nullable(), state: z.string() });

export const resetStorageResultSchema = z.object({
  site: z.string(),
  /** The folder under `<stateDir>/archive/` that holds the old state. */
  archive: z.string(),
  /** Objects deleted from the site's bucket (by this reset, over all its runs). */
  objectsDeleted: z.number(),
  /** This run went on from an earlier one that stopped. */
  resumed: z.boolean(),
  codePrepare: finished.extend({ siteRelease: z.string().nullable(), codeRelease: z.string().nullable() }),
  sync: finished,
});
export type ResetStorageResult = z.output<typeof resetStorageResultSchema>;

export const resetStorageOperationSchema = operationSchemaOf(resetStorageResultSchema);
