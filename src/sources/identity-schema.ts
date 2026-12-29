// The identity tables of the site's state database (identity.ts): their SQL schema and row shapes.
import type { ReleaseObservation } from './provenance.js';

export type BindingBasis = 'adopted-live' | 'accepted' | 'primary' | 'qualified';

export interface BindingRow {
  site: string;
  source: string;
  native_id: string;
  page_id: string;
  basis: BindingBasis;
  created_at: string;
}

export interface SourceIdRow {
  site: string;
  source: string;
  plugin: string;
  /** The accepted upstream binding (no secrets), or null when the plugin reports none. */
  binding: string | null;
  created_at: string;
}

export type LedgerState = 'observed' | 'bound' | 'published';

export interface LedgerRow {
  page_id: string;
  /** The source that owns the ID; null: seen in the store, owner never established. */
  owner: string | null;
  native_id: string | null;
  state: LedgerState;
  /** The latest path known for the page (store or binding), or null. */
  path: string | null;
  /** Its path in the current live / preview release (null: not there now). */
  live_path: string | null;
  preview_path: string | null;
  /** The highest live/preview generation it was seen in (0: never seen in the store). */
  generation: number;
  first_seen: string;
}

export interface Acceptance {
  page_id: string;
  from_owner: string | null;
  to_source: string;
  accepted_at: string;
  accepted_by: string;
}

/**
 * A source taken out of the site for good (retirement.ts). Its rows in the other tables stay: a page ID it had is
 * never given to another page.
 */
export interface RetiredSource {
  source: string;
  /** The plugin it was bound with. */
  plugin: string;
  /** 1 for the first retirement of the site, then one more each time: a release names the ones it was made after. */
  version: number;
  retired_at: string;
  retired_by: string;
  /** The preview that was compared after it (exactly the pages of the other sources); null: none yet. */
  checked_preview: string | null;
}

export interface LedgerHead {
  channel: 'live' | 'preview';
  site_release: string;
  generation: number;
}

/** One page in the store's live or preview chain. */
export interface PublishedPage {
  page_id: string;
  path: string;
  channel: 'live' | 'preview';
  generation: number;
  /** In the channel's current (head) release, not only an older one. */
  current: boolean;
}

/** What a store read returns: every page of the chains walked, and the heads they started from. */
export interface PublishedPages {
  heads: { live: LedgerHead | null; preview: LedgerHead | null };
  pages: PublishedPage[];
  /** Every release walked, with its exact-content digests and provenance. */
  releases?: ReleaseObservation[];
  /** The stores' provenance transition markers (first generation with records), per channel. */
  transitions?: Record<'live' | 'preview', number | null>;
  /** A read that could not be completed for a definite reason (e.g. the history limit), as an engine error. */
  error?: { code: 'SOURCE_HISTORY_LIMIT'; message: string };
}

export interface IdentityState {
  bindings: BindingRow[];
  sourceIds: SourceIdRow[];
  ledger: LedgerRow[];
  acceptances: Acceptance[];
  heads: LedgerHead[];
  /** The sources taken out for good: every reader treats them as absent. */
  retired: RetiredSource[];
  /** When the ledger was first filled from the store (every rollback-reachable release); null: never. */
  backfilledAt: string | null;
}

export const IDENTITY_SCHEMA = `
CREATE TABLE IF NOT EXISTS source_bindings (
  site TEXT NOT NULL,
  source TEXT NOT NULL,
  native_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  basis TEXT NOT NULL CHECK (basis IN ('adopted-live', 'accepted', 'primary', 'qualified')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (site, source, native_id),
  UNIQUE (site, page_id)
);
CREATE TABLE IF NOT EXISTS source_ids (
  site TEXT NOT NULL,
  source TEXT NOT NULL,
  plugin TEXT NOT NULL,
  binding TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (site, source)
);
CREATE TABLE IF NOT EXISTS page_ledger (
  site TEXT NOT NULL,
  page_id TEXT NOT NULL,
  owner TEXT,
  native_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('observed', 'bound', 'published')),
  path TEXT,
  live_path TEXT,
  preview_path TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  first_seen TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (site, page_id)
);
CREATE TABLE IF NOT EXISTS ledger_heads (
  site TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('live', 'preview')),
  site_release TEXT NOT NULL,
  generation INTEGER NOT NULL,
  verified_at TEXT NOT NULL,
  PRIMARY KEY (site, channel)
);
CREATE TABLE IF NOT EXISTS ownership_acceptances (
  site TEXT NOT NULL,
  page_id TEXT NOT NULL,
  from_owner TEXT,
  to_source TEXT NOT NULL,
  accepted_at TEXT NOT NULL,
  accepted_by TEXT NOT NULL,
  PRIMARY KEY (site, page_id)
);
CREATE TABLE IF NOT EXISTS page_paths (
  site TEXT NOT NULL,
  page_id TEXT NOT NULL,
  path TEXT NOT NULL,
  first_generation INTEGER NOT NULL,
  last_generation INTEGER NOT NULL,
  PRIMARY KEY (site, page_id, path)
);
CREATE TABLE IF NOT EXISTS retired_sources (
  site TEXT NOT NULL,
  source TEXT NOT NULL,
  plugin TEXT NOT NULL,
  version INTEGER NOT NULL,
  retired_at TEXT NOT NULL,
  retired_by TEXT NOT NULL,
  checked_preview TEXT,
  PRIMARY KEY (site, source)
);
CREATE TABLE IF NOT EXISTS source_meta (
  site TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (site, key)
);
`;
