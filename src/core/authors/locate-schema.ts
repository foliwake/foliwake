// Input and output of `authors.locate`: which pages of which sites a source document feeds, or which page a
// preview or live address shows, with what an author needs to act on it (guide: «Author extension»).
//
// What the fields can hold: IDs, paths, releases and times written by the engine; addresses built from the
// site's settings; a document's native ID as its source names it. No free text.
import { z } from 'zod';

import { GRANT_ROLES } from '../permissions.js';

/** A source's native ID of a document: a Drive file ID, a source-relative file path. */
const nativeId = z.string().min(1).max(512);

export const locateInput = z.union([
  z.strictObject({ document: nativeId }),
  z.strictObject({
    host: z
      .string()
      .min(1)
      .max(253)
      .regex(/^[a-z0-9.-]+$/),
    path: z.string().min(1).max(1000).startsWith('/'),
  }),
]);

export type LocateInput = z.output<typeof locateInput>;

/** A channel's head that holds the page: the site release, its generation and commit time. */
const channelState = z.object({ release: z.string(), generation: z.number(), at: z.string() }).nullable();

export const SOURCE_KINDS = ['google-docs', 'drive-markdown', 'git', 'drupal', 'other'] as const;

export const pageLocationSchema = z.object({
  site: z.string(),
  org: z.string(),
  /** The source and document that feed the page; null: the page is in no selected snapshot (a working folder). */
  source: z.object({ id: z.string(), plugin: z.string(), kind: z.enum(SOURCE_KINDS), document: z.string() }).nullable(),
  page: z.object({ id: z.string(), path: z.string().nullable(), title: z.string().nullable() }),
  /** The document to edit (Google Docs, a Drive file); null when the source has no such address. */
  editUrl: z.string().nullable(),
  /** This page on the preview host, the live host, and the author view of its document (Google Docs only). */
  previewUrl: z.string().nullable(),
  liveUrl: z.string().nullable(),
  viewUrl: z.string().nullable(),
  /** The heads that hold the page; null: the page is not in that channel. */
  preview: channelState,
  live: channelState,
  /** The site's current heads: what `expect` names for publish and unpublish. */
  heads: z.object({ preview: z.string().nullable(), live: z.string().nullable() }),
  /**
   * `none`: live renders what the preview does; `preview`: the preview is newer than live (or the page is only in
   * the preview); `source`: the document is newer than the preview shows (the last sync read a newer one, or its
   * source holds another revision now than the last sync read).
   */
  differs: z.enum(['none', 'preview', 'source']),
  /**
   * Whether the source was asked about the document just now (a Google Drive file: its type and version). False:
   * `source.kind` and `differs` are as of the last sync (the source has no such check, or did not answer in time).
   */
  sourceChecked: z.boolean(),
  /** What the caller may do on this site, from the grant read now. */
  access: z.object({ role: z.enum(GRANT_ROLES), preview: z.boolean(), publish: z.boolean() }),
  /** Problem codes the preview of the page shows (a block shown as a problem box); a publication refuses them. */
  problems: z.array(z.string()),
});

export type PageLocation = z.output<typeof pageLocationSchema>;

export const locateSchema = z.object({
  /** Several when one document feeds pages of several sites; empty: no page the caller may see. */
  matches: z.array(pageLocationSchema),
});
