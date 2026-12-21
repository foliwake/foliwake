// The contracts of `pages.tree`, `pages.list` and `pages.search`: the Pages screen of a site of any size,
// read a folder, a page of a list or a search at a time, and the `select` of `channels.publish` and
// `channels.changes`. Every answer names the preview and live releases it was read from, so a client
// sends that preview back as `expect.preview` and counts, tree and publication agree.
//
// What the fields can hold: IDs, paths, statuses, counts and source IDs are written by the engine; a
// title is the page's own (its front matter), scrubbed of the site's private values.
import { CHROME_SLOTS } from '@foliwake/release-formats/site-chrome';
import { z } from 'zod';

import { isValidId } from '../../content/paths.js';
import { siteId, siteReleaseId } from '../release-ids.js';

/** A folder: `/` (the whole site) or a page path without a trailing slash, e.g. `/lessons/ge`. */
export const folderPath = z
  .string()
  .max(1000)
  .regex(/^\/(?:[^/\u0000-\u001f\u007f]+(?:\/[^/\u0000-\u001f\u007f]+)*)?$/);

export const pageIdSchema = z.string().refine(isValidId);

/** An opaque position in a list; it holds the releases it was given for. */
export const cursorSchema = z
  .string()
  .max(2000)
  .regex(/^[A-Za-z0-9_-]+$/);

export const PAGE_FILTERS = ['toPublish', 'notLive', 'edited', 'dataUpdated', 'attention'] as const;

const sourceId = z.string().min(1).max(200);
const limitOf = (max: number) => z.number().int().min(1).max(max).optional();

export const treeInput = z.strictObject({
  site: siteId,
  path: folderPath,
  /** The preview the caller read; refused (PREVIEW_CHANGED) when it is another one now. */
  preview: siteReleaseId.nullable().optional(),
  cursor: cursorSchema.optional(),
  /** Pages per answer (default 100). */
  limit: limitOf(500),
});

export const listInput = z.strictObject({
  site: siteId,
  /**
   * Only these: differing from live, not on live, edited in the source, with data updated, or needing attention
   * (any of the first, third and fourth).
   */
  filter: z.enum(PAGE_FILTERS).optional(),
  source: sourceId.optional(),
  preview: siteReleaseId.nullable().optional(),
  cursor: cursorSchema.optional(),
  /** Pages per answer (default 50). */
  limit: limitOf(500),
});

export const searchInput = z.strictObject({
  site: siteId,
  /** Matched in titles and paths, ignoring case. */
  q: z.string().trim().min(1).max(200),
  source: sourceId.optional(),
  preview: siteReleaseId.nullable().optional(),
  /** Matches per answer (default 50). */
  limit: limitOf(200),
});

const MAX_SELECTED = 20_000;

/**
 * What a publication takes, resolved on the server against the preview of `expect.preview`: the named
 * pages as they are, and the pages in the named folders that differ from live, less `exclude`.
 * `excludeFolders` leaves out the pages of folders inside a named folder; for a page in both, the
 * nearest of the folders around it decides.
 */
export const selectSchema = z
  .strictObject({
    pages: z.array(pageIdSchema).max(MAX_SELECTED).optional(),
    folders: z.array(folderPath).max(1000).optional(),
    exclude: z.array(pageIdSchema).max(MAX_SELECTED).optional(),
    excludeFolders: z.array(folderPath).max(1000).optional(),
  })
  .refine((select) => Boolean(select.pages?.length || select.folders?.length), {
    message: 'Name pages or folders.',
  });

export type Select = z.output<typeof selectSchema>;

export const pageSchema = z.object({
  id: z.string(),
  /** The preview path; a live-only page's live path. */
  path: z.string(),
  title: z.string().nullable(),
  /** The folder it is listed in: its parent, or its own path when it is that folder's page. */
  folder: z.string(),
  status: z.enum(['new', 'changed', 'moved', 'same', 'live-only']),
  /** In the preview and different from live: a publication of it changes live. */
  publishable: z.boolean(),
  /** Its source changed after the preview was built: a new preview would show the edit. */
  edited: z.boolean(),
  /** What it shows from collections changed since its preview: a new preview would show the new data. */
  dataUpdated: z.boolean(),
  livePath: z.string().nullable(),
  source: z.string().nullable(),
  /** The site's header or footer (a shared part shown on other pages), not a page of its own. */
  shared: z.enum(CHROME_SLOTS).nullable(),
  /** Where to review it (a shared part: on a page that shows it); null when there is no address. */
  links: z.object({ preview: z.string().nullable(), live: z.string().nullable() }),
});

export const folderSchema = z.object({
  path: z.string(),
  label: z.string(),
  pages: z.number(),
  toPublish: z.number(),
  notLive: z.number(),
  edited: z.number(),
  dataUpdated: z.number(),
  children: z.object({ folders: z.number(), pages: z.number() }),
});

const releases = {
  preview: z.string().nullable(),
  live: z.string().nullable(),
  /** False when edits in the sources cannot be told (`edited` is then false everywhere). */
  editsKnown: z.boolean(),
  /** False when changed data cannot be told (`dataUpdated` is then false everywhere). */
  dataKnown: z.boolean(),
};

export const treeSchema = z.object({
  ...releases,
  /** The folder asked for, with its counts (`/`: the whole site). */
  folder: folderSchema,
  /** Its subfolders, all of them, sorted. */
  folders: z.array(folderSchema),
  /** A page of its pages, its own page first; `cursor` continues (null: no more). */
  pages: z.array(pageSchema),
  cursor: z.string().nullable(),
  /**
   * `/` only, on its first page: the pages that need attention (publishable, edited or data updated) at every depth,
   * and every folder above them, so their branches open without a request per folder.
   */
  attention: z.object({ total: z.number(), pages: z.array(pageSchema), folders: z.array(folderSchema) }).optional(),
});

export const listSchema = z.object({
  ...releases,
  /** Every page the filter keeps, not only this answer's. */
  total: z.number(),
  pages: z.array(pageSchema),
  cursor: z.string().nullable(),
});

export const searchSchema = z.object({
  ...releases,
  /** Every match, not only this answer's. */
  total: z.number(),
  pages: z.array(pageSchema),
  /** The folders above the matches, so only their branches open. */
  folders: z.array(folderSchema),
});

export type PageAnswer = z.output<typeof pageSchema>;
