// The server's sites in a database: one interface,
// SQLite now (sqlite.ts), Postgres for Cloud later, as with accounts. The store
// keeps what it is given; the rules of a site entry and of the whole registry
// are the loader's (src/sites/config.ts), applied by src/sites/site-writes.ts
// before every write. Entries hold credentials only as variable NAMES.

export type JsonObject = Record<string, unknown>;

/** One site as stored: its entry exactly as the file used to hold it. */
export interface StoredSite {
  id: string;
  /** The organisation that owns the site (exactly one; the entry's `org`, else the default one). */
  org: string;
  entry: JsonObject;
  /** Counts this site's changes from 1; `expect` names it. */
  revision: number;
  createdAt: number;
  updatedAt: number;
}

/** One change of a site, kept for good: who, when, what the entry became. */
export interface SiteRevision {
  site: string;
  revision: number;
  at: number;
  actor: string;
  action: SiteAction;
  entry: JsonObject;
}

export type SiteAction = 'create' | 'update';

/** A change the caller saw the site before: at `revision`, or not there at all. */
export type SiteExpect = { revision: number } | { absent: true };

export interface SiteWrite {
  id: string;
  entry: JsonObject;
  expect: SiteExpect;
}

export type SiteWriteResult =
  | { ok: true; revision: number; sites: Record<string, number> }
  /** A site is not as `expect` says. */
  | { ok: false; reason: 'conflict'; site: string; current: number | null }
  /** Another site changed after the caller validated the registry: validate again. */
  | { ok: false; reason: 'moved'; revision: number }
  /** A site names an organisation that does not exist. */
  | { ok: false; reason: 'organization'; site: string; org: string };

/** A site removed for good (`sites.delete`): its row and revisions go, the audit keeps the removal. */
export interface SiteRemoval {
  id: string;
  /** The revision the caller saw. */
  expectRevision: number;
  actor: string;
  /** What the audit keeps beside the site, its organisation and revision (no secrets, no paths). */
  details: JsonObject;
}

/** Who still names the site: memberships narrowed to it, open invitations naming it, CI keys of it. */
export interface SiteReferences {
  memberships: number;
  invitations: number;
  ciKeys: number;
}

export type SiteRemoveResult =
  | { ok: true; revision: number; org: string }
  | { ok: false; reason: 'conflict'; current: number | null }
  /** Memberships, invitations or CI keys name the site: a new site with its id would inherit them. */
  | { ok: false; reason: 'referenced'; references: SiteReferences };

export interface SiteStore {
  /** Counts every change to any site: what running services compare to see one. */
  revision(): Promise<number>;
  /** Every site in the order it was added, read at one revision. */
  list(): Promise<{ revision: number; sites: StoredSite[] }>;
  get(id: string): Promise<StoredSite | null>;
  /** The latest changes of a site, newest first. */
  history(id: string, limit: number): Promise<SiteRevision[]>;
  /**
   * Applies every write or none, only when the store is still at `basedOn` (the
   * revision the caller validated against), each site is as its `expect` says
   * and `unchanged()` (run inside the transaction) still holds: the server
   * file the caller validated against is the file now.
   */
  write(writes: readonly SiteWrite[], context: { basedOn: number; actor: string; action: SiteAction; unchanged: () => boolean }): Promise<SiteWriteResult>;
  /** Removes the site when it is at `expectRevision` and nothing names it; the audit records it (one transaction). */
  remove(removal: SiteRemoval): Promise<SiteRemoveResult>;
  /**
   * The one boundary for the server file too: `apply` (synchronous: it replaces
   * the file) runs holding the store's write lock, only when the store is still at
   * `basedOn`, and the store revision then moves, so site writers validated
   * against the old file validate again and running services reload.
   */
  writeServerSettings(basedOn: number, apply: () => void): Promise<{ ok: true; revision: number } | { ok: false; revision: number }>;
  /** Local services to nudge after a change, registered within `freshSince` (older ones are dropped). */
  listeners(freshSince: number): Promise<Array<{ port: number; pid: number }>>;
  /** Registers (or refreshes) a loopback UDP port that takes nudges. */
  listen(port: number, pid: number): Promise<void>;
  unlisten(port: number): Promise<void>;
  close(): void;
}
