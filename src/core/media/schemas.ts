// The contracts of `media.*`: the media catalog of a site (docs/contracts/media-catalog.md), its items by the names
// people use. Bytes never travel here: a file is uploaded through the files API first (docs/contracts/files-api.md)
// and named by its SHA-256.
//
// A change carries a request id the client makes once and sends again unchanged on every retry, so a change whose
// answer was lost is applied at most once. A change of an item also carries the revision (`rev`) the client saw.
import { CHROME_SLOTS } from '@foliwake/release-formats/site-chrome';
import { z } from 'zod';

import { isItemIdOf, isPath, timeOfRequestId } from '../../catalog/index.js';
import { cursorSchema } from '../pages/schemas.js';
import { siteId } from '../release-ids.js';

const TEXT_MAX = 2000;
const TAGS_MAX = 100;

/** The kinds of items, as the catalog has them (media-catalog.md §4.1). */
const ITEM_KINDS = ['image', 'audio', 'text', 'geojson', 'indexed', 'video', 'file'] as const;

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

const extension = z.string().regex(/^[a-z0-9]{1,16}$/);

/** A file the site's store already holds: uploaded through the files API. */
const storedFile = z.strictObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().min(1),
  /**
   * How it is stored, without the dot: the extension of a format the catalog knows and checks (`png`, `mp3`), or `fwdl`
   * for a file of any content that is only downloaded.
   */
  ext: extension,
  /** With `fwdl`, and only then: the extension the file had, such as `pdf`, or `bin` for none. */
  original: extension.optional(),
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

/** The revision is the one the client saw, also of an item in the trash. */
export const trashInput = z.strictObject({ site: siteId, request: requestId, item: itemName, rev });
export const restoreInput = trashInput;

export const getInput = z.strictObject({ site: siteId, item: itemName });

/** Whose pages are asked for. */
export const usesInput = getInput;

export const listInput = z.strictObject({
  site: siteId,
  /** Items below this folder, subfolders included. */
  folder: itemPath.optional(),
  kind: z.enum(ITEM_KINDS).optional(),
  /** Only items with every one of these tags. */
  tags: tags.optional(),
  /** A text in the path, title, alt or a tag, ignoring case. */
  query: z.string().trim().min(1).max(200).optional(),
  /** Only pictures nobody gave an alt text; one saved empty, as decoration, is not among them. */
  withoutAlt: z.literal(true).optional(),
  /** The items in the trash, which no other list has. */
  trashed: z.literal(true).optional(),
  /**
   * `path` (default), or `newest`: the time of the current version, the latest first, then the path. In the trash it is
   * the time an item was put there.
   */
  order: z.enum(['path', 'newest']).optional(),
  cursor: cursorSchema.optional(),
  /** Items per answer (default 50). */
  limit: z.number().int().min(1).max(200).optional(),
});

/** The names of one request of `media.resolve`. */
export const RESOLVE_MAX = 200;

export const resolveInput = z.strictObject({
  site: siteId,
  names: z.array(itemName).min(1).max(RESOLVE_MAX),
  /** Tell the files of each item's versions too, to compare a local file with. */
  versions: z.boolean().optional(),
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
  /** Of a file that is only downloaded (`ext` is `fwdl`): the extension its author's file had; else null. */
  original: z.string().nullable(),
  at: z.string(),
  by: z.string(),
};

const altAnswer = z.union([z.string(), z.record(z.string(), z.string())]).nullable();

const itemFields = {
  id: z.string(),
  path: z.string(),
  /** `image`, `audio`, `text`, `geojson`, `indexed`, `video`, or `file`: one that is only downloaded. */
  kind: z.string(),
  title: z.string(),
  alt: altAnswer,
  tags: z.array(z.string()),
  /** The revision a change of the item names. */
  rev: z.number(),
  /** `trashed`: in the trash. It keeps its names and versions, no page may newly show it, and it can be restored. */
  state: z.enum(['active', 'trashed']),
  /** When it was put in the trash, and by whom; null for an active item. */
  trashed: z.object({ at: z.string(), by: z.string() }).nullable(),
};

export const itemRow = z.object({ ...itemFields, current: z.object(versionFields) });

export const resolvedSchema = z.object({
  /** The site's limit of an image, in bytes: a page may not show a larger one. */
  maxBytes: z.number(),
  /** One answer for each name, in the order asked; a name given twice has one. */
  names: z.array(
    z.object({
      name: z.string(),
      /** The item the name means, as in a list; null when there is none the caller may read. */
      item: itemRow
        .extend({
          size: z.object({ width: z.number(), height: z.number() }).nullable(),
          /** Only when asked for: the files of its newest 50 versions, the oldest of them first. */
          versions: z.array(z.object({ n: z.number(), sha256: z.string(), ext: z.string() })).optional(),
          /** With `versions`: false when the item has earlier ones too, which are not told. */
          versionsComplete: z.boolean().optional(),
        })
        .nullable(),
      /** For an unknown path: up to three names of pictures nearest to it. */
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
      /** Pixels as the picture is shown; null for a file that is none, or without a record of its check. */
      width: z.number().nullable(),
      height: z.number().nullable(),
    }),
  ),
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

/** The most pages one answer of `media.uses` names; its counts are of all of them. */
export const USES_MAX = 200;

const channelUses = z.object({
  /** How many of its pages show the item. */
  pages: z.number(),
  /** The versions they show, the newest first; a page that shows two of them counts at both. */
  versions: z.array(z.object({ n: z.number(), pages: z.number() })),
});

const sourceState = z.enum(['has', 'gone', 'unknown']);

const usedOnPage = z.object({
  path: z.string(),
  /** What it is in this channel: the header or footer of other pages, or null for a page of its own. */
  shared: z.enum(CHROME_SLOTS).nullable(),
  /** The versions the page shows there, the earliest first. */
  versions: z.array(z.number()),
  /** Where to look at it; null when there is no address. */
  link: z.string().nullable(),
});

const usingPage = z.object({
  id: z.string(),
  title: z.string().nullable(),
  /** Its path in the preview; that of the live site when the preview does not have the page. */
  path: z.string(),
  /** The site's header or footer, which other pages show; not a page of its own. As `path`, of the preview first. */
  shared: z.enum(CHROME_SLOTS).nullable(),
  /**
   * Whether what its source brought last still has the page: a new preview builds only such a page again. `unknown`: it
   * may be in a working folder, which is read by the preview itself, or its source cannot be read.
   */
  source: sourceState,
  /** Null: the page is not there, or does not show the item there. */
  live: usedOnPage.nullable(),
  preview: usedOnPage.nullable(),
});

export const usesSchema = z.object({
  item: z.string(),
  /** The number of the current version, read after the releases. */
  current: z.number(),
  /** The revision of the item at that moment. */
  rev: z.number(),
  /** Null: there is no such release yet. */
  live: channelUses.nullable(),
  preview: channelUses.nullable(),
  /** The preview's pages that show it, by whether their source still has them. */
  sources: z.object({ has: z.number(), gone: z.number(), unknown: z.number() }),
  /** How many pages show the item on the live site, in the preview or in both. */
  total: z.number(),
  /** The first 200 of them, in path order. */
  pages: z.array(usingPage),
});

export const createPlanSchema = z.object({
  files: z.array(
    z.object({
      /**
       * What `media.create` would meet now. `new`: a new item. `unchanged`: the item at the path shows this file.
       * `taken`: the path names an item with another file. `trashed`: the path names an item in the trash, whatever its
       * file. `duplicate`: another item shows this file. `refused`: see `problem`.
       */
      outcome: z.enum(['new', 'unchanged', 'taken', 'trashed', 'duplicate', 'refused']),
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
export type ItemUses = z.infer<typeof usesSchema>;
export type ChannelUses = z.infer<typeof channelUses>;
export type UsingPage = z.infer<typeof usingPage>;
export type SourceState = z.infer<typeof sourceState>;
export type UsedOnPage = z.infer<typeof usedOnPage>;
export type Change = z.infer<typeof changeSchema>;
export type ResolvedNames = z.infer<typeof resolvedSchema>;
export type RequestView = z.infer<typeof requestSchema>;
export type StoredFile = z.infer<typeof storedFile>;
