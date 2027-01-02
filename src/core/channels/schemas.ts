// The contracts of `channels.unpublish` and `channels.rollback`. Both change live, so both require
// `expect.live`: the live site release the caller saw. The publisher refuses (PUBLISH_SUPERSEDED)
// when live is another one, also when it changes before the commit, and never rebases over it.
//
// Both are long operations (src/core/operations): the answer is the operation, and its result is
// the operation result every long write gives (src/core/operation-result.ts).
import { CHROME_SLOTS } from '@foliwake/release-formats/site-chrome';
import { z } from 'zod';

import { isValidId } from '../../content/paths.js';
import { paging } from '../redirects/page.js';
import { rollbackRedirects } from '../redirects/rollback.js';
import { operationResultSchema } from '../operation-result.js';
import { idempotencyKeySchema, operationSchemaOf } from '../operations/schemas.js';
import { siteId, siteReleaseId } from '../release-ids.js';
import { cursorSchema, pageSchema, selectSchema } from '../pages/schemas.js';
import { DETAIL_PAGES_MAX, changeDetailSchema } from './change-detail-schema.js';
import { collectionNames, waitingCollection } from './collections.js';

const expectLive = z.strictObject({ live: siteReleaseId });

const tableOptions = {
  redirectReview: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  includeRedirects: z.boolean().optional(),
  acceptRedirectOmissions: z.boolean().optional(),
};

export const unpublishInput = z
  .strictObject({
    ...tableOptions,
    site: siteId,
    pages: z.array(z.string().refine(isValidId)).min(1),
    expect: expectLive.extend({ preview: siteReleaseId.optional() }),
    idempotencyKey: idempotencyKeySchema.optional(),
  })
  .refine((input) => !input.includeRedirects || !!input.expect.preview)
  .refine((input) => !input.redirectReview || (input.includeRedirects && !!input.expect.live))
  .refine((input) => !input.acceptRedirectOmissions || input.includeRedirects);

/** `channels.unpreview`: one page leaves the preview (by its path), live is unchanged. `expect.preview`: the preview the caller saw. */
export const unpreviewInput = z.strictObject({
  site: siteId,
  path: z.string().min(1).max(1000).startsWith('/'),
  expect: z.strictObject({ preview: siteReleaseId }),
  idempotencyKey: idempotencyKeySchema.optional(),
});

export const rollbackInput = z.strictObject({
  site: siteId,
  /** A site release on the committed chain of live. */
  to: siteReleaseId,
  /** The live release as the caller saw it: refused when live moved on since. */
  expect: expectLive,
  idempotencyKey: idempotencyKeySchema.optional(),
});

export const channelOperationSchema = operationSchemaOf(operationResultSchema);
export type ChannelOperation = z.output<typeof channelOperationSchema>;

const commit = z.string().regex(/^[0-9a-f]{40}$/);
/** The same bound as `sites.create`'s bundle: 512 KiB under the API's 1 MB body. */
const bundle = z
  .string()
  .min(1)
  .max(Math.ceil((512 * 1024) / 3) * 4)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/);

/**
 * `channels.preview`: rebuild the preview from the selected sources. `expect.preview` is the preview
 * release the caller saw (null: none yet); refused when the preview moved on. With `code`, the pages
 * are compiled against that commit, prepared on the server from the bundle (a pushed project's code).
 */
export const previewInput = z
  .strictObject({
    site: siteId,
    /** null: every page, and every lookup. */
    pages: z.array(z.string().refine(isValidId)).nullable(),
    includeRedirects: z.boolean().optional(),
    /** Renews the lookups of these collections beside the named pages, or alone with `pages: []`. */
    collections: collectionNames.optional(),
    expect: z.strictObject({ preview: siteReleaseId.nullable() }),
    code: z.strictObject({ bundle, commit }).nullable().optional(),
    idempotencyKey: idempotencyKeySchema.optional(),
  })
  .refine((input) => input.pages?.length !== 0 || input.includeRedirects || input.collections)
  .refine((input) => input.pages !== null || !input.collections, {
    message: 'A preview of every page renews every collection: name none, or name the pages.',
  });

/** What the preview operation stores as its input: the bundle stays in the site's state, by its hash. */
export const previewWork = z.strictObject({
  site: siteId,
  pages: z.array(z.string()).nullable(),
  includeRedirects: z.boolean().optional(),
  collections: collectionNames.optional(),
  expect: z.strictObject({ preview: siteReleaseId.nullable() }),
  /** `bundleId`: this operation's own bundle file (a retry with the same key names the same one). */
  code: z.strictObject({ commit, bundleId: z.string().regex(/^[0-9a-f]{64}$/) }).nullable(),
});

/**
 * `channels.changes`: what publishing the preview the caller saw would change on live. With `select`
 * (pages/schemas.ts), only what a publication of that selection would change.
 */
export const changesInput = z
  .strictObject({
    site: siteId,
    preview: siteReleaseId,
    select: selectSchema.optional(),
    /** Also how each page differs, and what a publication does about code (change-detail-schema.ts). */
    detail: z.boolean().optional(),
    /** With `detail`: goes on where an answer stopped; refused (CURSOR_STALE) when a release is another one now. */
    cursor: cursorSchema.optional(),
    /** With `detail`: pages per answer. */
    limit: z.number().int().min(1).max(DETAIL_PAGES_MAX).optional(),
  })
  .refine((input) => input.detail || (input.cursor === undefined && input.limit === undefined), {
    message: 'cursor and limit need detail.',
  });
export const changesSchema = z.object({
  preview: z.string(),
  live: z.string().nullable(),
  /** Pages of the preview that live lacks or renders otherwise: what a publication of them changes. */
  pages: z.array(z.object({ id: z.string(), path: z.string(), change: z.enum(['new', 'changed']) })),
  /** Pages on live that the preview does not have (publishing does not remove them); with `select`, in its folders. */
  onlyLive: z.array(z.object({ id: z.string(), path: z.string() })),
  /** What waits in the lookups of collections; absent: nothing, or `select` was given, which is of pages. */
  collections: z.array(waitingCollection).optional(),
  /** With `select`: exactly the pages a publication of it sends, in path order. */
  selected: z.array(pageSchema).optional(),
  /** With `detail` only. */
  detail: changeDetailSchema.optional(),
});

/**
 * `channels.rollbackChanges`: what making an earlier site release live again would change on live now.
 * `to` names it; `before` names a release whose parent it is (the one live before a publication).
 */
export const rollbackChangesInput = z.union([
  z.strictObject({ site: siteId, to: siteReleaseId, ...paging }),
  z.strictObject({ site: siteId, before: siteReleaseId, ...paging }),
]);
const rollbackPage = z.object({
  id: z.string(),
  path: z.string(),
  title: z.string().nullable(),
  change: z.enum(['returns', 'removed', 'changed', 'moved']),
  livePath: z.string().nullable(),
  /** The header or footer of every page: changing it changes every page. */
  shared: z.enum(CHROME_SLOTS).nullable(),
});
export const rollbackChangesSchema = z.object({
  redirects: rollbackRedirects.optional(),
  /** The live release this was compared with: the `expect.live` of the rollback. */
  live: z.string(),
  to: z.string(),
  /** The target's code: `changes` when it is not live's (every page then renders with it). */
  code: z.object({ changes: z.boolean(), live: z.string(), to: z.string() }),
  /** Pages that differ, by address. Code and redirects can change independently. */
  pages: z.array(rollbackPage),
  /** The collections whose records go back too, also when only private fields do; absent: none. */
  collections: z.array(z.string()).optional(),
  /** The pages of their own live serves after the rollback (the header and footer are not counted). */
  pagesAfter: z.number().int().nonnegative(),
});

/**
 * `channels.publish`: pages of the preview the caller reviewed go live. `expect.preview` is required.
 * Either `pages` (their IDs) or `select` (pages and folders, resolved on the server against that preview).
 */
export const publishInput = z
  .strictObject({
    site: siteId,
    ...tableOptions,
    pages: z.array(z.string().refine(isValidId)).optional(),
    select: selectSchema.optional(),
    /** The lookups of these collections go live as the reviewed preview has them; alone with `pages: []`. */
    collections: collectionNames.optional(),
    expect: z.strictObject({ preview: siteReleaseId, live: siteReleaseId.optional() }),
    idempotencyKey: idempotencyKeySchema.optional(),
  })
  .refine((input) => !input.redirectReview || (input.includeRedirects && !!input.expect.live))
  .refine((input) => !input.acceptRedirectOmissions || input.includeRedirects)
  .refine((input) => input.pages?.length !== 0 || input.includeRedirects || input.collections)
  .refine((input) => (input.pages === undefined) !== (input.select === undefined), {
    message: 'Give either pages or select.',
  });

const selectedPage = z.object({ id: z.string(), path: z.string() });

/** What a publication stores as its input: the page IDs, and with `select` the pages it resolved to. */
export const publishWork = z
  .strictObject({
    site: siteId,
    ...tableOptions,
    pages: z.array(z.string()),
    collections: collectionNames.optional(),
    expect: z.strictObject({ preview: siteReleaseId, live: siteReleaseId.optional() }),
    selected: z.array(selectedPage).optional(),
  })
  .refine((input) => input.pages.length > 0 || input.includeRedirects || input.collections);

/** The answer of `channels.publish`: the operation; with `select`, the pages it publishes. */
export const publishAnswerSchema = channelOperationSchema.extend({ selected: z.array(selectedPage).optional() });
