// The media catalog of a site as core answers it (`media.*`, src/core/media/schemas.ts, core-contract): pictures by
// name, with versions. Bytes travel apart (api/media-files.ts).

/** What a picture shows: one text, or one for each language; null: never said. */
export type AltText = string | Record<string, string> | null;

/** A stored file as a change names it. */
export interface StoredFile {
  sha256: string;
  bytes: number;
  ext: string;
}

export interface MediaVersion extends StoredFile {
  n: number;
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

export interface MediaList {
  items: MediaRow[];
  total: number;
  cursor: string | null;
}

export interface MediaQuery {
  folder?: string;
  tags?: string[];
  query?: string;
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
  outcome: 'new' | 'unchanged' | 'taken' | 'duplicate' | 'refused';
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
}

export type ChangeProcedure = keyof ChangePayloads;

/** A change as it is sent. */
export type ChangeInput = { site: string; request: string } & ChangePayloads[ChangeProcedure];
