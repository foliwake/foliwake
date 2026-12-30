// The contract of `sources.sync`. Sync reads sources into private snapshots and
// selects them; preview and live are unchanged, so it takes no `expect`: a
// selection is ordered by its attempt, and a newer one always wins.
//
// What the result can hold (spec: the engine's SyncResult whole, without
// absolute paths): IDs, states, codes, counts, digests and site paths written
// by the engine; source-relative document paths; a plugin's locations and
// observed values as the plugin returned them. Free text is scrubbed in
// sync.ts: messages, fixes, revisions, bindings, acquisition notes.
import { z } from 'zod';

import { isValidId } from '../../content/paths.js';
import { problemSchema } from '../../shared/problems.js';
import { idempotencyKeySchema, operationSchemaOf } from '../operations/schemas.js';

export const syncInput = z.strictObject({
  site: z.string().min(1),
  /** One source, or every enabled one. */
  target: z.union([z.strictObject({ source: z.string().min(1) }), z.strictObject({ all: z.literal(true) })]),
  /** true: a working-folder source gets a snapshot that validates the folder (the CLI); otherwise refused. */
  allowWorkingFolder: z.boolean().optional(),
  /** Read every item again instead of keeping unchanged ones from the selected snapshot. */
  full: z.boolean().optional(),
  /**
   * Read only these items (fast preview, E1): native IDs of the one targeted source, or page IDs found in the
   * selected snapshots of the targeted sources. Every other item is kept when its content fingerprint (or
   * revision) is unchanged and read otherwise; a source the scope does not name is not synced. Not with `full`.
   */
  scope: z
    .strictObject({
      items: z.array(z.string().min(1).max(512)).min(1).max(50).optional(),
      pages: z.array(z.string().refine(isValidId)).min(1).max(50).optional(),
    })
    .optional(),
  /** A migration's prepared code (cd_…): read and check the sources against it instead of live code. */
  validationCode: z.string().regex(/^cd_[0-9a-f]{64}$/).optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
});

const origin = z.union([
  z.object({ kind: z.literal('file'), file: z.string(), line: z.number(), column: z.number() }),
  z.object({ kind: z.literal('element'), document: z.string(), tab: z.string().nullable().optional(), element: z.string(), field: z.string().nullable().optional() }),
]);

const diagnostic = z.object({
  code: z.string(),
  severity: z.enum(['error', 'warning']),
  operation: z.string(),
  source: z.string(),
  nativeId: z.string().nullable(),
  origin: origin.nullable(),
  message: z.string(),
  fix: z.string().nullable(),
  retryable: z.boolean(),
  /** Every item that claims one page path (CONTENT_PATH_DUPLICATE): its document path, native ID, modified time when known. */
  claimants: z.array(z.object({ document: z.string().nullable(), nativeId: z.string(), modifiedAt: z.string().nullable(), path: z.string() })).optional(),
});

const item = z.object({
  native_id: z.string(),
  page_id: z.string(),
  path: z.string(),
  document: z.string(),
  revision: z.string().nullable(),
  digest: z.string(),
  locations: z.unknown(),
  observed: z.unknown().optional(),
});

const acquisition = z.object({
  provider: z.string(),
  commit: z.string().nullable(),
  treeOid: z.string().nullable(),
  method: z.string().nullable(),
  entries: z.number(),
  readable: z.number(),
  downloaded: z.number(),
  repaired: z.number(),
  requests: z.number(),
  notes: z.array(z.object({ code: z.string(), severity: z.string(), message: z.string() })),
});

export const syncOutcome = z.object({
  site: z.string(),
  source: z.string(),
  plugin: z.string(),
  mode: z.enum(['working-folder', 'snapshot']),
  status: z.string(),
  accepted: z.boolean(),
  code: z.string().nullable(),
  message: z.string(),
  attempt: z.number().nullable(),
  snapshot: z.string().nullable(),
  selected: z.object({ snapshot: z.string(), sequence: z.number(), selected_at: z.string() }).nullable(),
  config_digest: z.string(),
  consistency: z.unknown().nullable(),
  revision: z.string().nullable(),
  binding: z.string().nullable(),
  items: z.array(item),
  diagnostics: z.array(diagnostic),
  /**
   * Every diagnostic for authors (src/shared/problems.ts): file, page, plain message, hint; the code and the
   * engine's text kept. Absent from results stored before it existed.
   */
  problems: z.array(problemSchema).optional(),
  retryAfterMs: z.number().nullable().optional(),
  acquisition: acquisition.optional(),
  /** What a scoped or incremental sync read and kept: native IDs and counts. */
  scope: z.unknown().optional(),
  /** Lists of an old sync that were removed (the operation's `detailsRemovedAt`): how many entries each had. */
  removedCounts: z.object({ items: z.number(), scope: z.record(z.string(), z.number()).optional() }).optional(),
});

export const syncResultSchema = z.object({ results: z.array(syncOutcome) });
export type SyncResultCore = z.output<typeof syncResultSchema>;

export const syncOperationSchema = operationSchemaOf(syncResultSchema);
