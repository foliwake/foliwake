// The records of the catalog journal (docs/contracts/media-catalog.md §2–§4), as replay produces and reads them.
// Entries come from the store and are checked field by field before they are used (rules/entry-shape.ts): these
// types describe a record after that check, never a promise about bytes read from a store.
import type { Digest } from '../../shared/canonical.js';

/** The owner of a catalog: the files of one site, or the organisation library (reserved). */
export type CatalogScope = { org: string; site: string } | { org: string; library: true };

/** Who asked for a change and when; `payload` is the digest of the entry's changes. */
export interface CatalogRequest {
  id: string;
  at: string;
  by: string;
  payload: Digest;
}

/** A version as a change names it; replay adds its number and stamp. */
export interface VersionFacts {
  sha256: string;
  ext: string;
  bytes: number;
  class: 'media' | 'private';
  /** Only of the kind `file`, and always there: the extension the author's file had (`pdf`), or `bin`. */
  original?: string;
}

export interface Expect {
  rev: number;
}

export type AltText = string | Record<string, string>;

export interface EditSet {
  title?: string;
  tags?: string[];
  fields?: { alt: AltText };
}

export type CatalogChange =
  | { op: 'epoch.open'; previous: string | null; last_seq: number; last_entry: Digest | null }
  | { op: 'item.create'; item: string; kind: string; path: string; title: string; version: VersionFacts }
  | { op: 'version.add'; item: string; expect: Expect; version: VersionFacts }
  | { op: 'item.edit'; item: string; expect: Expect; set: EditSet }
  | { op: 'item.move'; item: string; expect: Expect; to: string }
  | { op: 'item.trash'; item: string; expect: Expect }
  | { op: 'item.restore'; item: string; expect: Expect };

/** The changes a writer may ask for; `epoch.open` is written by the journal itself. */
export type ItemChange = Exclude<CatalogChange, { op: 'epoch.open' }>;

/** The schemas of entries (contract §3): each has every change of the one before with the same meaning, and more. */
export type EntrySchema = 'catalog-entry/1' | 'catalog-entry/2' | 'catalog-entry/3' | 'catalog-entry/4';

export interface CatalogEntry {
  schema: EntrySchema;
  scope: CatalogScope;
  epoch: string;
  seq: number;
  prev: Digest | null;
  request: CatalogRequest;
  job: null;
  changes: CatalogChange[];
}

export interface Stamp {
  at: string;
  by: string;
}

export interface ItemVersion extends VersionFacts, Stamp {
  n: number;
}

export interface CatalogItem {
  id: string;
  kind: string;
  path: string;
  title: string;
  aliases: string[];
  tags: string[];
  fields: { alt?: AltText };
  origins: never[];
  state: 'active' | 'trashed';
  /** Only in the trash: when it was put there, and by whom. */
  trashed?: Stamp;
  rev: number;
  current: number;
  versions: ItemVersion[];
  created: Stamp;
}

/** The void reasons of contract §4.2, in the order they are checked. */
export type VoidReason =
  | 'request-reused'
  | 'request-expired'
  | 'unknown-item'
  | 'item-changed'
  | 'item-trashed'
  | 'item-exists'
  | 'name-taken'
  | 'same-path'
  | 'kind-differs'
  | 'same-state';

export interface RequestRecord {
  seq: number;
  payload: Digest;
  result: 'applied' | 'void';
  reason?: VoidReason;
  later?: { seq: number; payload: Digest }[];
}

export interface CatalogState {
  schema: 'catalog-state/1';
  scope: CatalogScope;
  epoch: string | null;
  seq: number;
  journal_time: string | null;
  items: Record<string, CatalogItem>;
  requests: Record<string, RequestRecord>;
  jobs: Record<string, never>;
}

/** The sequence and digest of one entry, as the root names it. */
export interface EntryRef {
  seq: number;
  entry: Digest;
}

/**
 * `catalog/v1/epoch.json`, the root (contract §2): the one mutable record of a scope. Its tip names the last committed
 * entry; a commit is the conditional write that moves it by one.
 */
export interface RootRecord {
  schema: 'catalog-epoch/2';
  scope: CatalogScope;
  epoch: string;
  previous: string | null;
  opening: EntryRef;
  generation: number;
  state: 'active';
  tip: EntryRef;
  admin: null;
}

/** `catalog/v1/genesis.json`: the founding identity of a journal, written once (contract §2). */
export interface GenesisRecord {
  schema: 'catalog-genesis/1';
  scope: CatalogScope;
  epoch: string;
  opening: Digest;
}
