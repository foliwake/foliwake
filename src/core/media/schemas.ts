// The contracts of `media.*`: the media catalog of a site (docs/contracts/media-catalog.md), its items by the names
// people use. Bytes never travel here: a file is uploaded through the files API first (docs/contracts/files-api.md)
// and named by its SHA-256.
//
// A change carries a request id the client makes once and sends again unchanged on every retry, so a change whose
// answer was lost is applied at most once. A change of an item also carries the revision (`rev`) the client saw.
import { z } from 'zod';

import { isItemIdOf, isPath, timeOfRequestId } from '../../catalog/index.js';
import { cursorSchema } from '../pages/schemas.js';
import { siteId, siteReleaseId } from '../release-ids.js';

const TEXT_MAX = 2000;
const TAGS_MAX = 100;

/** The path of an item: 1 to 10 segments of `a-z 0-9 _ -` joined by `/`, at most 200 characters, no extension. */
export const itemPath = z.string().max(200).refine(isPath);

/** An item as a client names it: its path, a former path, or `~` and its id (as in `asset:~<id>`). */
export const itemName = z
  .string()
  .max(200)
  .refine((name) => (name.startsWith('~') ? isItemIdOf('site', name.slice(1)) : isPath(name)));

/** `rq_<YYYYMMDDThhmmssZ>_<12 characters of 0-9 a-h j k m n p-t v-z>`; the time is when the client made it. */
export const requestId = z
  .string()
  .max(40)
  .refine((id) => timeOfRequestId(id) !== null);

const text = z.string().max(TEXT_MAX);
const title = text.min(1);
const tags = z.array(z.string().trim().min(1).max(100)).max(TAGS_MAX);
const language = z.string().regex(/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/);
/** What a picture shows: one text, or one for each language. */
const alt = z.union([text, z.record(language, text)]);
const rev = z.number().int().min(1);

/** A file the site's store already holds: uploaded through the files API. */
const storedFile = z.strictObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().min(1),
  /** Its extension without the dot: `png`. */
  ext: z.string().regex(/^[a-z0-9]{1,16}$/),
});

export const createInput = z.strictObject({
  site: siteId,
  request: requestId,
  path: itemPath,
  file: storedFile,
  /** Default: the last segment of the path. */
  title: title.optional(),
  alt: alt.optional(),
  tags: tags.optional(),
  /** Make a second item over a file another item already shows; without it that is refused (MEDIA_DUPLICATE). */
  allowDuplicate: z.boolean().optional(),
});

export const addVersionInput = z.strictObject({
  site: siteId,
  request: requestId,
  item: itemName,
  rev,
  file: storedFile,
});

export const editInput = z
  .strictObject({
    site: siteId,
    request: requestId,
    item: itemName,
    rev,
    title: title.optional(),
    alt: alt.optional(),
    /** The whole new list. */
    tags: tags.optional(),
  })
  .refine((input) => input.title !== undefined || input.alt !== undefined || input.tags !== undefined);

export const moveInput = z.strictObject({ site: siteId, request: requestId, item: itemName, rev, to: itemPath });

export const getInput = z.strictObject({ site: siteId, item: itemName });

export const listInput = z.strictObject({
  site: siteId,
  /** Items below this folder, subfolders included. */
  folder: itemPath.optional(),
  kind: z.enum(['image']).optional(),
  /** Only items with every one of these tags. */
  tags: tags.optional(),
  /** A text in the path, title, alt or a tag, ignoring case. */
  query: z.string().trim().min(1).max(200).optional(),
  cursor: cursorSchema.optional(),
  /** Items per answer (default 50). */
  limit: z.number().int().min(1).max(200).optional(),
});

/** The names of one request of `media.resolve`. */
export const RESOLVE_MAX = 200;

export const resolveInput = z.strictObject({ site: siteId, names: z.array(itemName).min(1).max(RESOLVE_MAX) });

export const pageUsesInput = z.strictObject({
  site: siteId,
  channel: z.enum(['preview', 'live']),
  /** The source whose pages are asked for; absent: only which release the channel shows. */
  source: z.string().min(1).max(200).optional(),
  /** The release the caller read before: refused when the channel shows another one now (MEDIA_RELEASE_CHANGED). */
  release: siteReleaseId.optional(),
  /** `next` of the answer before. */
  after: z.string().max(2000).optional(),
});

/** The most files one plan is asked for: a query travels in its address. */
const PLAN_FILES_MAX = 20;

export const createPlanInput = z.strictObject({
  site: siteId,
  files: z
    .array(z.strictObject({ path: itemPath, file: storedFile }))
    .min(1)
    .max(PLAN_FILES_MAX),
});

export const treeInput = z.strictObject({
  site: siteId,
  /** The folder whose subfolders are listed; absent: the top. */
  folder: itemPath.optional(),
});

export const tagsInput = z.strictObject({ site: siteId });

export const requestInput = z.strictObject({ site: siteId, request: requestId });

const versionFields = {
  n: z.number(),
  sha256: z.string(),
  ext: z.string(),
  bytes: z.number(),
  at: z.string(),
  by: z.string(),
};

const altAnswer = z.union([z.string(), z.record(z.string(), z.string())]).nullable();

const itemFields = {
  id: z.string(),
  path: z.string(),
  kind: z.string(),
  title: z.string(),
  alt: altAnswer,
  tags: z.array(z.string()),
  /** The revision a change of the item names. */
  rev: z.number(),
};

export const itemRow = z.object({ ...itemFields, current: z.object(versionFields) });

export const resolvedSchema = z.object({
  /** The site's limit of an image, in bytes: a page may not show a larger one. */
  maxBytes: z.number(),
  /** One answer for each name, in the order asked. */
  names: z.array(
    z.object({
      name: z.string(),
      /** The item the name means, as in a list; null when there is none the caller may read. */
      item: itemRow.extend({ size: z.object({ width: z.number(), height: z.number() }).nullable() }).nullable(),
      /** For an unknown path: up to three existing names nearest to it. */
      near: z.array(z.string()),
    }),
  ),
});

export const listSchema = z.object({
  items: z.array(itemRow),
  /** How many items fit the filters, on every page together. */
  total: z.number(),
  /** The position of the next page; null on the last one. */
  cursor: z.string().nullable(),
});

export const itemSchema = z.object({
  ...itemFields,
  /** Former paths; each still names the item. */
  aliases: z.array(z.string()),
  created: z.object({ at: z.string(), by: z.string() }),
  /** The number of the current version. */
  current: z.number(),
  versions: z.array(
    z.object({
      ...versionFields,
      /** Pixels as the picture is shown; null when the store has no record of its check. */
      width: z.number().nullable(),
      height: z.number().nullable(),
    }),
  ),
});

const pageUse = z.object({
  /** Where on the page: `body:image:1`. */
  occ: z.string(),
  /** The reference as written. This and what follows: null for an item the caller may not read. */
  as: z.string().nullable(),
  item: z.string().nullable(),
  /** The number of the version the page was built from, and its file. */
  version: z.number().nullable(),
  sha256: z.string().nullable(),
});

export const pageUsesSchema = z.object({
  /** The site release the channel shows; null when it has none. */
  release: z.string().nullable(),
  /** Of a preview, and only when its record is there: how it was made from the source. */
  made: z
    .object({
      /** The source's revision, a commit for Git; null for a source without revisions. */
      revision: z.string().nullable(),
      /** Whether that preview made every page of the source anew, and kept none from an earlier release. */
      whole: z.boolean(),
    })
    .nullable(),
  /** The pages of the source by path, some at a time; also those of which no source is known any more. */
  pages: z.array(
    z.object({
      id: z.string(),
      path: z.string(),
      /** The digest of the page's HTML, the same on both channels. */
      body: z.string(),
      /** Of a preview: the digest of the Markdown it was made from; null when it was not kept. */
      markdown: z.string().nullable(),
      /** The items it shows, in document order; null when the store no longer has the record of them. */
      uses: z.array(pageUse).nullable(),
    }),
  ),
  /** Where the next answer goes on; null after the last page. */
  next: z.string().nullable(),
});

export const changeSchema = z.object({
  request: z.string(),
  /** `unchanged`: the item already was as asked, and nothing was written. */
  outcome: z.enum(['created', 'changed', 'unchanged']),
  item: itemSchema,
});

export const requestSchema = z.object({
  request: z.string(),
  /**
   * `applied` and `void` (it changed nothing: `reason`) are final. `pending`: written and not committed yet. `unknown`:
   * the catalog has no record of it now. Send a pending or unknown request again with the same id.
   */
  state: z.enum(['applied', 'void', 'pending', 'unknown']),
  reason: z.string().nullable(),
});

export const createPlanSchema = z.object({
  files: z.array(
    z.object({
      /**
       * What `media.create` would meet now. `new`: a new item. `unchanged`: the item at the path shows this file.
       * `taken`: the path names an item with another file. `duplicate`: another item shows this file. `refused`: see
       * `problem`.
       */
      outcome: z.enum(['new', 'unchanged', 'taken', 'duplicate', 'refused']),
      /** The item it met; null for none, or for one the caller may not read. */
      item: z.object({ id: z.string(), path: z.string() }).nullable(),
      problem: z.object({ code: z.string(), message: z.string() }).nullable(),
    }),
  ),
});

const folderView = z.object({
  name: z.string(),
  path: z.string(),
  /** Items below it, subfolders included. */
  items: z.number(),
  /** Its own immediate subfolders. */
  folders: z.number(),
});

export const treeSchema = z.object({
  folder: z.string().nullable(),
  /** Items right in the folder. */
  items: z.number(),
  folders: z.array(folderView),
});

export const tagsSchema = z.object({
  /** The most used first. */
  tags: z.array(z.object({ tag: z.string(), items: z.number() })),
  /** How many tags are in use; the list holds at most 200 of them. */
  total: z.number(),
});

export type CreatePlan = z.infer<typeof createPlanSchema>;
export type PlannedFile = CreatePlan['files'][number];
export type FolderView = z.infer<typeof folderView>;
export type MediaTree = z.infer<typeof treeSchema>;
export type TagList = z.infer<typeof tagsSchema>;
export type ItemRow = z.infer<typeof itemRow>;
export type ItemView = z.infer<typeof itemSchema>;
export type ItemList = z.infer<typeof listSchema>;
export type Change = z.infer<typeof changeSchema>;
export type ResolvedNames = z.infer<typeof resolvedSchema>;
export type PageUses = z.infer<typeof pageUsesSchema>;
export type RequestView = z.infer<typeof requestSchema>;
export type StoredFile = z.infer<typeof storedFile>;
