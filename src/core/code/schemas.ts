// The contracts of `code.prepare`, `code.release` and `code.rollback`. All three are long
// operations (src/core/operations): the answer is the operation, its result the operation result
// every long write gives (src/core/operation-result.ts).
//
// `code.prepare` takes no `expect`: it writes an immutable code release named by its content and
// changes neither preview nor live, so there is nothing a caller saw that it could replace. On a
// site without a live release it makes release 1 (that code, no pages): there is no live to expect. The two
// that change live code require `expect.live`, the live site release the caller saw; the publisher
// refuses (PUBLISH_SUPERSEDED) when live is another one, also when it changes before the commit.
import { z } from 'zod';

import { acceptWiderSitemap, operationResultSchema } from '../operation-result.js';
import { idempotencyKeySchema, operationSchemaOf } from '../operations/schemas.js';
import { codeReleaseId, sequence, siteId, siteReleaseId, sourceRevision } from '../release-ids.js';

/** A Git revision of the site's code checkout (a branch, tag or SHA); never an option. */
export const gitRevision = z.string().min(1).max(256).regex(/^[^-\s]\S*$/, 'a Git revision: no leading "-", no spaces');

export const expectLive = z.strictObject({ live: siteReleaseId });

export const codePrepareInput = z.strictObject({
  site: siteId,
  /** The clean commit to copy the code from (default HEAD). */
  rev: gitRevision.optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
});

export const codeReleaseInput = z.strictObject({
  site: siteId,
  /** The prepared code release that becomes live code; pages stay as they are. */
  code: codeReleaseId,
  /** The commit it was prepared from, when several were: recorded with the release. */
  sourceRevision: sourceRevision.optional(),
  /** Deployment ordering: an older one than live code's is refused as superseded. */
  sequence: sequence.optional(),
  expect: expectLive,
  idempotencyKey: idempotencyKeySchema.optional(),
});

export const codeRollbackInput = z.strictObject({
  site: siteId,
  /** Code that was live before (on the committed chain of live). */
  to: codeReleaseId,
  expect: expectLive,
  acceptWiderSitemap: acceptWiderSitemap.optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
});

export const codeOperationSchema = operationSchemaOf(operationResultSchema);

/**
 * `code.deploy`: the production deploy of a site's frontend in ONE operation («merge to main = release»): code prepare of exactly `rev`, every page rebuilt against it in preview, then,
 * when the site's `codeRelease` is `auto` and the automatic checks pass, the release of exactly that
 * pair (`migration.commit` with the expect of its own prepare and `sequence`). It can release only
 * the preview it prepared itself, so a deploy key never needs `migration commit`.
 */
export const codeDeployInput = z.strictObject({
  site: siteId,
  /** The full commit SHA to deploy (the tip the caller checked). */
  rev: z.string().regex(/^[0-9a-f]{40}$/),
  /** Deployment ordering (the CI run id): an older one than live code's is not released. */
  sequence: sequence.optional(),
});

/** Where a deploy's time went (always measured; numbers and fixed names only, never keys or content). */
export const deployTimingsSchema = z.object({
  totalMs: z.number(),
  /** Wall time of each step that ran: `codePrepare`, `liveCheck`, `rebuild`, `review`, `release`. */
  steps: z.record(z.string(), z.number()),
  /** Per step: store requests (HTTP attempts), their summed wall time (concurrent requests add up) and bytes down. */
  stepStore: z.record(z.string(), z.object({ requests: z.number(), requestMs: z.number(), bytesDown: z.number() })).optional(),
  /** Pages the rebuild compiled against the new code. */
  pagesBuilt: z.number(),
  /** Store requests (HTTP attempts) and bytes; `notModified`: object checks the store answered without sending the bytes. */
  store: z.object({ requests: z.number(), get: z.number(), put: z.number(), notModified: z.number(), bytesDown: z.number(), bytesUp: z.number() }),
  /** Object requests in flight per phase at most. */
  concurrency: z.number(),
});

const gate = z.object({ gate: z.enum(['prepared', 'pages', 'problems', 'contract', 'live', 'data']), ok: z.boolean(), detail: z.string() });

export const codeDeploySchema = z.object({
  /** `released`: code and pages are live as one site release; `prepared`: waiting in preview (manual, or held by a check); `failed`: nothing new is in preview. */
  result: z.enum(['released', 'prepared', 'failed']),
  mode: z.enum(['auto', 'manual']),
  revision: z.string(),
  codeRelease: z.string().nullable(),
  previewRelease: z.string().nullable(),
  /** `sr_…@cd_…`: what a manual Release names. */
  expect: z.string().nullable(),
  /** The live site release this deploy made, and the one it replaced. */
  siteRelease: z.string().nullable(),
  previousSiteRelease: z.string().nullable(),
  /** Why it was not released (auto) or what failed; null when released, or prepared by `manual`. */
  code: z.string().nullable(),
  reason: z.string().nullable(),
  gates: z.array(gate),
  /** The steps' own results: the rebuild in preview and, when it was attempted, the release. */
  rebuild: operationResultSchema.nullable(),
  release: operationResultSchema.nullable(),
  at: z.string(),
  /** Where the time went (absent in records written before it was measured). */
  timings: deployTimingsSchema.nullable().optional(),
  /** The deploy's row in the operations table (`operation get`); absent in records written before it had one. */
  operation: z.string().optional(),
});

export type CodeDeploy = z.output<typeof codeDeploySchema>;
