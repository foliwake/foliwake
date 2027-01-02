// The contract of `sites.status`. The output schema is the privacy boundary:
// keys not listed here are dropped, so a new engine field does not reach a
// client until it is added with a decision on what it may hold.
//
// What the fields can hold, and who sees to it:
// - Written by the engine, safe by construction: operation, site and content release
//   IDs of committed work, kinds, states, timestamps, snapshot IDs, signatures, numbers.
// - Stored as submitted, before validation, so checked in read-status.ts: page IDs,
//   `rollback_to`, an operation's `code_release`.
// - Free text, scrubbed in read-status.ts: messages, errors, cache targets, revisions,
//   repository identities.
import { z } from 'zod';

import { collectionOfSite } from '../channels/collections.js';

// Stored records older than a field do not have it.
const nullableString = z.string().nullable().default(null);
const nullableNumber = z.number().nullable().default(null);

const repository = z.object({ mode: z.enum(['remote', 'local']), identity: z.string() }).nullable().default(null);

const blockWarning = z.object({
  code: z.string(),
  block: z.string(),
  code_release: z.string(),
  old_signature: z.string(),
  new_signature: z.string().nullable(),
  page_count: z.number(),
  pages: z.array(z.string()),
  message: z.string(),
});

const operation = z.object({
  operation_id: z.string(),
  kind: z.string(),
  state: z.string(),
  pages: z.array(z.string()),
  created_at: z.string(),
  message: nullableString,
  site_release: nullableString,
  generation: nullableNumber,
  rollback_to: nullableString,
  code_release: nullableString,
  source_revision: nullableString,
  source_repository: repository,
  block_warnings: z.array(blockWarning),
  preview_mode: z.enum(['selected', 'full', 'migration']).nullable().default(null),
  /** A write of live whose outcome is open brings other redirects: recovery may bring them live. */
  redirects: z.literal(true).optional(),
  /** The collections whose lookups it publishes, or whose versions it withdraws. */
  collections: z.array(z.string()).optional(),
  /** When the lists of this old operation were removed (a time); what is listed here stays. */
  details_removed_at: z.string().optional(),
});

const live = z.object({
  generation: z.number(),
  site_release: z.string(),
  content_release: z.string(),
  code_release: z.string(),
  operation: nullableString,
  committed_at: z.string(),
  source_revision: nullableString,
  source_repository: repository,
  parent: nullableString,
  operation_kind: nullableString,
  /** The sitemap that the site code asks for (null: it does not); `none`: why there is none. */
  sitemap: z
    .object({
      target: z.string(),
      urls: z.number(),
      none: z.enum(['no-address', 'closed', 'no-pages', 'off', 'address-changed']).nullable(),
    })
    .nullable()
    .default(null),
});

const preview = z.object({
  generation: z.number(),
  site_release: z.string(),
  content_release: z.string(),
  code_release: z.string(),
  committed_at: z.string(),
});

const sourceInput = z.object({
  snapshot: z.string(),
  sequence: z.number(),
  revision: nullableString,
  selected_at: z.string(),
});

const previewVersion = z.object({
  site_release: z.string(),
  generation: z.number(),
  committed_at: z.string(),
  pages: z.array(z.string()).nullable(),
  inputs: z.record(z.string(), sourceInput).nullable(),
  code_release: z.string(),
  live_code_release: z.string().nullable(),
  prepared_for_code: z.string().optional(),
  preview_update: z.enum(['selected', 'migration']).optional(),
  source_revision: z.string().optional(),
});

/** New code on its way to live (src/core/sites/code-rollout.ts). */
const codeRollout = z.object({
  /** The code waiting in preview, every page rebuilt against it; null when the preview holds live code. */
  pending: z
    .object({ codeRelease: z.string(), sourceRevision: nullableString, previewRelease: z.string(), preparedAt: z.string(), liveCodeRelease: nullableString })
    .nullable(),
  /** The newest attempt to prepare one, a failed one included. */
  lastAttempt: z
    .object({ operationId: z.string(), state: z.string(), message: nullableString, codeRelease: nullableString, sourceRevision: nullableString, at: z.string() })
    .nullable(),
  /** The release one step back from live (for `channels.rollback`); null when live is itself a rollback. */
  rollbackTo: nullableString,
  /** Live was made by a rollback (from the live site release itself): going back needs a named release. */
  liveIsRollback: z.boolean(),
  /** The site's `codeRelease`: `auto` releases a deploy when its checks pass, `manual` waits for Release. */
  mode: z.enum(['auto', 'manual']).default('auto'),
  /** The last `code deploy` of the site (src/core/code/deploy-record.ts); null when there was none here. */
  lastDeploy: z
    .object({
      result: z.enum(['released', 'prepared', 'failed']),
      mode: z.enum(['auto', 'manual']),
      revision: z.string(),
      codeRelease: nullableString,
      previewRelease: nullableString,
      siteRelease: nullableString,
      code: nullableString,
      reason: nullableString,
      gates: z.array(z.object({ gate: z.string(), ok: z.boolean(), detail: z.string() })),
      at: z.string(),
    })
    .nullable()
    .default(null),
});

const pendingCache = z.object({
  target: nullableString,
  pending: z.number(),
  attempts: z.number(),
  lastError: nullableString,
});

const bytes = z.number().int().positive();

/** One kind's size limit on the site (src/files/size-limits.ts): effective, set, default, ceiling. */
const kindLimit = z.object({
  maxBytes: bytes,
  /** `files.limits.<kind>.maxBytes` of the site; null: the default. */
  siteMaxBytes: bytes.nullable(),
  defaultBytes: bytes,
  /** The installation's ceiling: no site limit goes above it. */
  ceilingBytes: bytes,
  /** A file at this limit may be over `workerMaxBytes`: a Worker host would not deliver it. */
  overWorkerCeiling: z.boolean(),
});

/** The file limits of a site with the `files` setting; null without it. */
const fileLimits = z.object({
  maxReleaseBytes: bytes,
  /** The installation's ceiling of `maxReleaseBytes`. */
  releaseCeilingBytes: bytes,
  /** What a Worker host delivers at most per file by default (its `MAX_ASSET_BYTES`), apart from file settings. */
  workerMaxBytes: bytes,
  limits: z.record(z.string(), kindLimit),
});

export const siteStatusInput = z.strictObject({
  site: z.string().min(1),
  /**
   * `all` (the default): every operation of the site's state database. `none`: `operations` is an empty
   * list, for a caller that does not show them (the rest of the answer, `codeRollout` included, is the same).
   */
  operations: z.enum(['all', 'none']).optional(),
});

export const siteStatusSchema = z.object({
  site: z.string(),
  org: z.string(),
  live: live.nullable(),
  preview: preview.nullable(),
  /** The current preview as a reviewable version: what `publish` is told to expect. */
  previewVersion: previewVersion.nullable(),
  operations: z.array(operation),
  pendingInvalidations: z.number(),
  pendingByCache: z.array(pendingCache),
  cache: z.object({ configured: z.boolean(), target: nullableString }),
  codeRollout,
  files: fileLimits.nullable().default(null),
  /** The lookups of collections on live, and what waits for them in the preview. */
  collections: z.array(collectionOfSite).default([]),
  /** Settings of the site that mean nothing any more, and what to do instead. */
  notes: z.array(z.string()).default([]),
});

export type SiteStatus = z.output<typeof siteStatusSchema>;
