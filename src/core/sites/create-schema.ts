// `sites.create`: input, the stored input of its operation, and its result.
import { z } from 'zod';

import { idempotencyKeySchema, operationSchemaOf } from '../operations/schemas.js';

/**
 * At most 12 characters: a created site must fit `<branch>--<site>--<org>` (D5). It starts with a
 * letter and has single inner hyphens, so its credential namespace `<SITE>__` (src/core/sites/tenant-rules.ts)
 * exists and is a valid environment-variable name: `{SITE}__PREVIEW_TOKEN` of `123abc` would be
 * `123ABC__PREVIEW_TOKEN`, which no configuration accepts, and `a--b` has no namespace at all.
 */
export const CREATED_SITE_ID_MAX = 12;
export const CREATED_SITE_ID = new RegExp(`^(?=.{1,${CREATED_SITE_ID_MAX}}$)[a-z](?:-?[a-z0-9])*$`);
/**
 * CREATED_SITE_ID in one line, for people: the server's own hints use it, and core-contract/rules.json carries
 * it to clients (with the pattern and the length), so no client writes the rule by hand.
 */
export const CREATED_SITE_ID_RULE =
  `Up to ${CREATED_SITE_ID_MAX} characters: lowercase letters, digits and single hyphens; ` +
  'starts with a letter, ends with a letter or digit.';
const ORG_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** A bundle of the project's commit, base64: at most 512 KiB of bundle, under the API's 1 MB body. */
export const MAX_BUNDLE_BASE64 = Math.ceil((512 * 1024) / 3) * 4;
const COMMIT = /^[0-9a-f]{40}$/;

export const siteCreateInput = z.strictObject({
  site: z.string().regex(CREATED_SITE_ID),
  org: z.string().regex(ORG_ID).optional(),
  /** Where the code will live (the checkout's `origin`); null: not decided yet. */
  repository: z.string().min(1).max(300).nullable().optional(),
  /** Release 1 from this commit; null: release 1 waits for the first `code prepare`. */
  code: z.strictObject({ bundle: z.string().min(1).max(MAX_BUNDLE_BASE64).regex(/^[A-Za-z0-9+/]+={0,2}$/), commit: z.string().regex(COMMIT) }).nullable().optional(),
  /** There must be no such site. */
  expect: z.strictObject({ absent: z.literal(true) }),
  idempotencyKey: idempotencyKeySchema.optional(),
});
export type SiteCreateInput = z.output<typeof siteCreateInput>;

/** What the operation row stores: the bundle stays in the site's state folder, named by its hash. */
export const siteCreateWork = z.strictObject({
  site: z.string(),
  org: z.string(),
  repository: z.string().nullable(),
  code: z.strictObject({ commit: z.string().regex(COMMIT), bundleSha256: z.string().regex(/^[0-9a-f]{64}$/) }).nullable(),
});
export type SiteCreateWork = z.output<typeof siteCreateWork>;

export const CREATE_STEPS = ['storage', 'checkout', 'release-1'] as const;

export const siteCreateResultSchema = z.object({
  site: z.string(),
  org: z.string(),
  addresses: z.object({ live: z.string().nullable(), preview: z.string().nullable(), branchPattern: z.string().nullable() }),
  /** `waiting`: no code was sent; the first `code prepare` makes release 1. */
  releaseOne: z.discriminatedUnion('state', [
    z.object({ state: z.literal('done'), siteRelease: z.string(), codeRelease: z.string(), commit: z.string() }),
    z.object({ state: z.literal('waiting') }),
  ]),
  /** Whether this operation created the site's bucket. */
  bucketCreated: z.boolean(),
});
export type SiteCreateResult = z.output<typeof siteCreateResultSchema>;

export const siteCreateOperationSchema = operationSchemaOf(siteCreateResultSchema);
