// The contracts of the answers about where items stand (docs/contracts/media-catalog.md §11): `media.uses`, the pages
// that show one item, and `media.unused`, the items that no page shows.
import { CHROME_SLOTS } from '@foliwake/release-formats/site-chrome';
import { z } from 'zod';

import { siteId } from '../release-ids.js';
import { getInput, itemFilters } from './schemas.js';

/** Whose pages are asked for. */
export const usesInput = getInput;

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

export const unusedInput = z.strictObject({ site: siteId, ...itemFilters });

/** The most items one answer of `media.unused` holds; its counts are of all of them. */
export const UNUSED_MAX = 5000;

/** The longest title such an answer holds: with it the largest one stays a few megabytes. */
export const UNUSED_TITLE_MAX = 200;

const readChannel = z.object({
  /** `none`: there is no such release yet. `unread`: there is one, and it cannot be read. */
  state: z.enum(['read', 'none', 'unread']),
  /** The site release; null for `none`. */
  release: z.string().nullable(),
  /** How many pages it has, headers and footers included; null when it was not read. */
  pages: z.number().nullable(),
});

const unusedItem = z.object({
  id: z.string(),
  path: z.string(),
  kind: z.string(),
  /** Null: longer than 200 characters. */
  title: z.string().nullable(),
  /** Of a file that is only downloaded: the extension its author's file had; else null. */
  original: z.string().nullable(),
  current: z.object({ n: z.number(), bytes: z.number(), at: z.string() }),
});

export const unusedSchema = z.object({
  live: readChannel,
  preview: readChannel,
  /** The catalog as it was read after the releases: the number of its last entry, 0 for an empty one. */
  catalog: z.object({ revision: z.number() }),
  /** False: `items` does not hold every item that no page shows, because a release was not read or there are too many. */
  complete: z.boolean(),
  /** How many items fit the filters and stand on no page; null when a release was not read, so nobody knows. */
  total: z.number().nullable(),
  /** The size of the current versions of all of them; null as `total`. */
  bytes: z.number().nullable(),
  /** The first 5000 of them, that with the oldest current version first; none when a release was not read. */
  items: z.array(unusedItem),
});

export type ItemUses = z.infer<typeof usesSchema>;
export type UnusedItems = z.infer<typeof unusedSchema>;
export type ReadChannel = z.infer<typeof readChannel>;
export type ChannelUses = z.infer<typeof channelUses>;
export type UsingPage = z.infer<typeof usingPage>;
export type SourceState = z.infer<typeof sourceState>;
export type UsedOnPage = z.infer<typeof usedOnPage>;
