// The media catalog of a site as core answers it (`media.*`, src/core/media/schemas.ts, core-contract): pictures by
// name, with versions. Bytes travel apart (api/media-files.ts).

/** What a picture shows: one text, or one for each language; null: never said. */
export type AltText = string | Record<string, string> | null;

/** A stored file as a change names it. */
export interface StoredFile {
  sha256: string;
  bytes: number;
  /** `fwdl` for a file that is only downloaded. */
  ext: string;
  /** Of a file that is only downloaded, and only of one: the extension its author's file had. */
  original?: string;
}

export interface MediaVersion extends Omit<StoredFile, 'original'> {
  n: number;
  /** Of a file that is only downloaded: the extension its author's file had; else null. */
  original: string | null;
  at: string;
  by: string;
}

interface MediaFields {
  id: string;
  path: string;
  kind: string;
  title: string;
  alt: AltText;
  tags: string[];
  /** The revision a change of the item names. */
  rev: number;
  state: 'active' | 'trashed';
  /** When it was put in the trash, and by whom; null for an active item. */
  trashed: { at: string; by: string } | null;
}

/** An item as a list shows it, with its current version. */
export interface MediaRow extends MediaFields {
  current: MediaVersion;
}

/** Width and height are null when the storage has no record of the picture's check. */
export type SizedVersion = MediaVersion & { width: number | null; height: number | null };

export interface MediaItem extends MediaFields {
  /** Former paths; each still names the item. */
  aliases: string[];
  created: { at: string; by: string };
  current: number;
  versions: SizedVersion[];
}

/** The pages of the live site or of the preview that show a picture. */
export interface ChannelUses {
  pages: number;
  /** The newest version first; a page that shows two versions counts at both. */
  versions: { n: number; pages: number }[];
}

export interface UsedOnPage {
  path: string;
  /** What it is in this channel; null for a page of its own. */
  shared: 'header' | 'footer' | null;
  versions: number[];
  link: string | null;
}

export interface UsingPage {
  id: string;
  title: string | null;
  path: string;
  shared: 'header' | 'footer' | null;
  /** Whether its source still has the page: only then does a new preview build it again. */
  source: 'has' | 'gone' | 'unknown';
  live: UsedOnPage | null;
  preview: UsedOnPage | null;
}

/** Where a picture stands (`media.uses`); a channel is null when it has no release yet. */
export interface MediaUses {
  item: string;
  current: number;
  rev: number;
  live: ChannelUses | null;
  preview: ChannelUses | null;
  /** The preview's pages that show it, by whether their source still has them. */
  sources: { has: number; gone: number; unknown: number };
  total: number;
  /** At most 200 of them. */
  pages: UsingPage[];
}

/** A release as `media.unused` read it: `none` is not there yet, `unread` is there and cannot be read. */
export interface ReadRelease {
  state: 'read' | 'none' | 'unread';
  release: string | null;
  /** Headers and footers included; null when it was not read. */
  pages: number | null;
}

/** An item that no page shows, with its current version. */
export interface NoPageRow {
  id: string;
  path: string;
  kind: string;
  /** Null: too long to tell. */
  title: string | null;
  original: string | null;
  current: { n: number; bytes: number; at: string };
}

/** The items that no page of the live site or of the preview shows (`media.unused`), at one moment. */
export interface MediaOnNoPage {
  live: ReadRelease;
  preview: ReadRelease;
  complete: boolean;
  /** Null: a release was not read, so nobody knows. */
  total: number | null;
  /** The size of the current versions of all of them. */
  bytes: number | null;
  /** At most 5000, those with the oldest current version. */
  items: NoPageRow[];
}

/** What narrows the items on no page; the server combines it with nothing else. */
export type NoPageQuery = Pick<MediaQuery, 'folder' | 'kind' | 'tags'>;

export interface MediaList {
  items: MediaRow[];
  total: number;
  cursor: string | null;
}

/** By path, or the latest first: by the time of the current version, in the trash by when it was put there. */
export type MediaOrder = 'path' | 'newest';

export interface MediaQuery {
  folder?: string;
  kind?: string;
  tags?: string[];
  query?: string;
  withoutAlt?: true;
  /** The trash, and nothing else. */
  trashed?: true;
  order?: MediaOrder;
  cursor?: string;
  limit?: number;
}

export interface MediaFolder {
  name: string;
  path: string;
  /** Items below it, subfolders included. */
  items: number;
  folders: number;
}

export interface MediaTree {
  folder: string | null;
  items: number;
  folders: MediaFolder[];
}

export interface MediaTags {
  tags: { tag: string; items: number }[];
  total: number;
}

/** What a create of one file would meet (`media.createPlan`). */
export interface PlannedFile {
  outcome: 'new' | 'unchanged' | 'taken' | 'trashed' | 'duplicate' | 'refused';
  item: { id: string; path: string } | null;
  problem: { code: string; message: string } | null;
}

export interface MediaChange {
  request: string;
  outcome: 'created' | 'changed' | 'unchanged';
  item: MediaItem;
}

export interface MediaRequest {
  request: string;
  state: 'applied' | 'void' | 'pending' | 'unknown';
  reason: string | null;
}

export type MediaEdit = { title?: string; alt?: string | Record<string, string>; tags?: string[] };

/** What every change of an item names: the item and the revision the person saw. */
interface OnItem {
  item: string;
  rev: number;
}

/** What each change of the catalog says, beside the site and its request id. */
export interface ChangePayloads {
  create: { path: string; file: StoredFile; title?: string; allowDuplicate?: boolean };
  addVersion: OnItem & { file: StoredFile };
  edit: OnItem & MediaEdit;
  move: OnItem & { to: string };
  trash: OnItem;
  restore: OnItem;
}

export type ChangeProcedure = keyof ChangePayloads;

/** A change as it is sent. */
export type ChangeInput = { site: string; request: string } & ChangePayloads[ChangeProcedure];
