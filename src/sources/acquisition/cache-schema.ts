// The acquisition cache's SQLite schema and shapes (cache.ts). The schema text is unchanged.

export const CACHE_SCHEMA = '1';
export const BUSY_TIMEOUT_MS = 5000;

/** The tables of cache.db (created when missing). */
export const CACHE_TABLES = `
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS objects (oid TEXT PRIMARY KEY, size INTEGER NOT NULL, lfs INTEGER NOT NULL, last_used INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS listings (id INTEGER PRIMARY KEY, tree_oid TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS listing_entries (listing_id INTEGER NOT NULL, seq INTEGER NOT NULL, path TEXT NOT NULL, mode TEXT NOT NULL, type TEXT NOT NULL, oid TEXT NOT NULL, size INTEGER, PRIMARY KEY (listing_id, seq));
      CREATE INDEX IF NOT EXISTS listing_entries_oid ON listing_entries (oid);
      CREATE TABLE IF NOT EXISTS results (id INTEGER PRIMARY KEY, commit_id TEXT NOT NULL, tree_oid TEXT NOT NULL, listing_id INTEGER NOT NULL, selection TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS oversize (oid TEXT PRIMARY KEY, size INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS leases (id TEXT PRIMARY KEY, kind TEXT NOT NULL, result_id INTEGER, pid INTEGER NOT NULL, host TEXT NOT NULL, expires_ms INTEGER NOT NULL);
    `;

export interface Binding {
  provider: 'github' | 'gitlab';
  /** Canonical https URL of the repository (no `.git`). */
  repository: string;
  subfolder: string;
}

export interface CacheResult {
  id: number;
  commit: string;
  treeOid: string;
  listingId: number;
  selection: string;
}

export interface Lease {
  id: string;
  kind: 'acquire' | 'read';
}

export interface CacheOptions {
  /** <stateDir>/sources/<source>/acquisition */
  root: string;
  binding: Binding;
  /** Bound of the stored objects of this binding (bytes). */
  maxCacheBytes: number;
  /** Results kept besides the current one and leased ones (current included). */
  keepResults: number;
  now?: () => number;
}

/** Bytes written by one temp object (a download in progress). */
export interface TempObject {
  write(chunk: Uint8Array): void;
  /**
   * Finishes the download: the bytes must hash to `oid` (and have `size`
   * when known). Stores the object (rename + row) and returns true, or
   * discards it and returns false on a mismatch.
   */
  finish(oid: string): Promise<boolean>;
  abort(): void;
  readonly bytes: number;
}
