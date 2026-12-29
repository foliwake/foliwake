// The answer of `channels.changes` with `detail` (docs/contracts/release-diff.md): the stored differences between live
// and the preview, page by page, and what a publication does about code. What is not known has a value of its own.
//
// What the fields can hold: IDs, digests, numbers, codes and page paths are the engine's. Titles, names of items and
// files, and source revisions are the authors' or a plugin's, scrubbed of the site's private values.
import { CHROME_SLOTS } from '@foliwake/release-formats/site-chrome';
import { z } from 'zod';
import { redirectChangesSchema } from './redirect-changes.js';

/** Pages in one answer, at most and by default: each may cost two reads of the store. */
export const DETAIL_PAGES_MAX = 100;

const release = z.object({
  id: z.string(),
  generation: z.number(),
  /** When it was committed to its channel. */
  at: z.string(),
  code: z.string(),
  htmlContract: z.number(),
  /** Every revision its code is recorded to come from; []: not recorded here. */
  codeRevisions: z.array(z.string()),
  /** The source snapshots its own operation was given; null: not recorded here. Other pages may be older. */
  sources: z.array(z.object({ id: z.string(), snapshot: z.string(), revision: z.string().nullable() })).nullable(),
});

/** What a publication does about code, by the same rules that publish it; advice where it says "known now". */
const publication = z.object({
  code: z.enum(['pages-only', 'pages-and-code', 'code-waits']),
  /** The code that is not live yet; null with `pages-only`. */
  newCode: z.string().nullable(),
  /**
   * What becomes of the pages only on live. `stay`: a publication leaves them; `removed-by-migration`: a publication
   * of pages leaves them, and the commit of this preview, which a migration made, takes them off live.
   */
  onlyLive: z.enum(['stay', 'removed-by-migration']),
  /** Why a publication would be refused as far as known now; it may be overstated. Null: could not be told. */
  blocked: z
    .array(
      z.object({
        code: z.enum(['SNAPSHOT_CHANGED', 'CODE_CHANGED', 'PREVIEW_UNVERIFIED']),
        /** The source a `SNAPSHOT_CHANGED` is about. */
        source: z.string().nullable(),
      }),
    )
    .nullable(),
});

/** `places`: how many places of the page use the version; null: not known. */
const versions = z.array(z.object({ version: z.number(), places: z.number().nullable() }));

const itemChange = z.object({
  item: z.string(),
  kind: z.string(),
  change: z.enum(['removed', 'added', 'fewer', 'more', 'replaced', 'other-versions']),
  live: versions,
  preview: versions,
  /** With `replaced`: at how many occurrences the version is another; else null. */
  replaced: z.number().nullable(),
  /** The item in Media now; null: Media has none for this caller, or `names` says why it was not asked. */
  now: z.object({ title: z.string(), path: z.string(), version: z.number() }).nullable(),
});

const fileFacts = z.object({ sha256: z.string(), bytes: z.number() }).nullable();

/** `withheld`: this caller may not read them; `count` and the warnings are told all the same. */
const details = z.enum(['shown', 'withheld']);

const difference = z.object({
  /** Made from the same source and the same versions of data and items; false: not the same, or not recorded. */
  sameInputs: z.boolean(),
  items: z.object({
    /** Not `compared`: only what whole lists of versions tell without the record of the places. */
    state: z.enum(['compared', 'record-missing', 'record-unreadable', 'binding-unreadable']),
    details,
    /** The items told as changed. */
    count: z.number(),
    changes: z.array(itemChange),
  }),
  /** Data files of the source. */
  files: z.object({
    state: z.enum(['compared', 'unreadable']),
    details,
    count: z.number(),
    changes: z.array(
      z.object({
        name: z.string(),
        companionOf: z.string().nullable(),
        change: z.enum(['added', 'removed', 'changed']),
        live: fileFacts,
        preview: fileFacts,
      }),
    ),
  }),
  /** The stored files of the page's pictures, which have no names. */
  pictureFiles: z.enum(['same', 'fewer', 'differ', 'not-known']),
  /** A difference besides these, such as the text. */
  other: z.enum(['none', 'differs', 'not-known']),
});

/** `pages` name it; it is shown there only when the release has it (`present`) and no access rule closes it. */
const partShown = z
  .object({ slots: z.array(z.enum(CHROME_SLOTS)), pages: z.number(), present: z.boolean() })
  .nullable();

const changedPage = z.object({
  id: z.string(),
  /** Its address in the preview; of a page only on live, the one there. */
  path: z.string(),
  title: z.string().nullable(),
  /** `role`: its entry is the same, and it becomes a header or footer page in a result, or stops being one. */
  change: z.enum(['new', 'changed', 'moved', 'live-only', 'role']),
  livePath: z.string().nullable(),
  /** `moved` and `live-only`: the page that has its live address in the preview; null: none. */
  livePathTakenBy: z.string().nullable(),
  /**
   * Its address names a header or footer: how many pages name it, on each channel. Null: it does on neither. A page
   * only on live is told by its live address on both.
   */
  shared: z.object({ live: partShown, preview: partShown }).nullable(),
  /** Null for a page that is on one side only. */
  difference: difference.nullable(),
});

/**
 * The ways this preview can go live: `pages`: they are published, live keeps its code; `new-code`: together with the
 * code that is not live; `migration`: the preview a migration made is committed as it is.
 */
const when = z.array(z.enum(['pages', 'new-code', 'migration']));

export const WARNING_CODES = [
  'PAGE_LOST_PICTURES',
  'PAGE_LOST_FILES',
  'PAGE_FEWER_PICTURE_FILES',
  'PAGE_NOT_COMPARED',
  'PAGE_BECOMES_PART',
  'PART_BECOMES_PAGE',
  'PAGES_ONLY_ON_LIVE',
  'PUBLIC_ADDRESS_GONE',
  'ADDRESSES_NOT_KNOWN',
  'ACCESS_RULES_DIFFER',
  'PREVIEW_MOVED',
  'LIVE_MOVED',
  'PARTS_NOT_KNOWN',
] as const;

export const changeDetailSchema = z.object({
  redirects: redirectChangesSchema.optional(),
  releases: z.object({ preview: release, live: release.nullable() }),
  /** Null: nothing is live. */
  sameCode: z.boolean().nullable(),
  /** Null: nothing is live, so nothing is said. */
  publication: publication.nullable(),
  /** `page` is null for a warning about the whole preview, which every answer of a list repeats. */
  warnings: z.array(
    /** `when`: the results it is about, for a warning about what becomes of public addresses. */
    z.object({ code: z.enum(WARNING_CODES), page: z.string().nullable(), when: when.optional() }),
  ),
  /** Every page of this answer was compared, and the headers and footers are known. */
  complete: z.boolean(),
  /** False: the header and footer pages could not be told, and `shared` is null everywhere. */
  partsKnown: z.boolean(),
  /**
   * Addresses of live that are no pages and that a result changes; null: not known. `removed`: a result does not have
   * it, whoever may read it on live. `closed`: anyone may read it on live, and a result asks for a token.
   */
  addressesGone: z
    .array(
      z.object({
        path: z.string(),
        kind: z.enum(['index', 'sitemap', 'icon', 'plain']),
        how: z.enum(['removed', 'closed']),
        when,
      }),
    )
    .nullable(),
  /** Whether Media said what its items are now; null: no item to ask about. */
  names: z.enum(['read', 'unread']).nullable(),
  /** With `select`: whether `edited` and `dataUpdated` of `selected` are known; else they are false everywhere. */
  marks: z.object({ editsKnown: z.boolean(), dataKnown: z.boolean() }).nullable(),
  /** Every page that differs, those only on live too. */
  total: z.number(),
  /** Up to `limit` of them, by address. */
  pages: z.array(changedPage),
  cursor: z.string().nullable(),
});

export type ChangeDetail = z.output<typeof changeDetailSchema>;
export type ChangedPage = z.output<typeof changedPage>;
export type ChangeWarning = ChangeDetail['warnings'][number];
