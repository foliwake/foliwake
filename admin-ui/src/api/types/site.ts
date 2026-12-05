// API types: the site view. Re-exported by ../types.ts.

import type { SiteAddresses } from './addresses';
import type { OperatorSettings, RawSiteConfig, SiteProblem } from './project';

// ------------------------------------------------------------------ site view

/** §2 "Secrets": the variable NAME and whether it is set — never a value. */
export interface CredentialRef {
  env: string;
  status: 'set' | 'missing';
}

/** §3 per-source `states.check` (Q7: labelled with the source's configDigest). */
export type SourceCheckState =
  'never' | { ok: boolean; at: string; target: string; configRevision: string; code?: string | null; message?: string };

/** The pinned revision of a snapshot-mode source (its selected snapshot). */
export interface PinnedRevision {
  snapshot: string;
  sequence?: number;
  /** Upstream revision (commit SHA, Drive version…) when the plugin reports one. */
  revision?: string | null;
  at: string;
  items: number;
}

/** §3 per-source `states.sync` (with the pinned revision; sync is an explicit action). */
export type SourceSyncState =
  | 'never'
  | (PinnedRevision & { errors: number; current?: boolean })
  | {
      failed: true;
      at: string;
      reason: string;
      code?: string | null;
      attempt?: number;
      selected?: PinnedRevision | null;
    };

/** The latest sync attempt of a source. */
export interface SyncAttempt {
  sequence: number;
  status: string;
  code: string | null;
  finished_at: string | null;
  errors: number;
}

/** §3: four facts kept apart. */
export interface SourceStates {
  plugin: 'installed' | 'disabled' | 'planned' | 'unavailable';
  /** Why the plugin cannot be used (failed to load, disabled by configuration, planned, not registered). */
  pluginReason?: string;
  /** The source's configDigest; null when the site could not be resolved. */
  config: { revision: string | null };
  check: SourceCheckState;
  sync: SourceSyncState;
}

/** §3 per-source entry of `SiteView.sources`. */
export interface SourceView {
  id: string;
  plugin: string;
  displayName: string;
  owns: string[];
  enabled: boolean;
  /** `working-folder`: read at command start (local Markdown); `snapshot`: synced snapshots. */
  mode?: 'working-folder' | 'snapshot';
  /** As written in the file. */
  settings: Record<string, unknown>;
  credentials: Record<string, CredentialRef>;
  states: SourceStates;
  /** Operator-only settings as written (read-only here). */
  operator?: OperatorSettings | null;
  /** The latest sync was not accepted; an older snapshot (or nothing) stays selected. */
  stale?: boolean;
  /** The latest sync attempt (running or finished). */
  latestAttempt?: SyncAttempt | null;
  /** `cli-push` only: whether `foliwake preview` has sent pages yet (absent for other plugins). */
  pushed?: boolean;
}

/** Site-level diagnostic (identity, provenance, unavailable plugins…); delivery is never affected by these. */
export interface SiteDiagnostic {
  code: string;
  severity: 'error' | 'warning';
  source: string | null;
  message: string;
}

/** Page-identity ledger at a glance (read-only, from the site's state database). */
export interface IdentitySummary {
  ledger: { observed: number; bound: number; published: number };
  acceptances: number;
  backfilledAt: string | null;
  verifiedHeads: { channel: string; site_release: string; generation: number }[];
  boundSources: { source: string; plugin: string; pages: number }[];
}

/** §3 lists the contents of SiteView but not its field names; these are assumed. */
export interface SiteView {
  id: string;
  /** Raw editable fields — exactly the site's entry of the config file. */
  raw: RawSiteConfig;
  /** Resolved absolute paths on the server (relative paths resolve against the config file). */
  resolved: { codeRoot?: string; stateDir?: string; sources?: Record<string, string> };
  credentials: {
    accessKey: CredentialRef | null;
    secretKey: CredentialRef | null;
    purgeToken: CredentialRef | null;
  };
  /** Preview-token status only. */
  previewToken: CredentialRef | null;
  /**
   * Where the site's cache purge token comes from (read-only; never the token): `variable` —
   * `cache.purgeTokenEnv`; `generated-file` — the file `pnpm cache:up` generated in the state
   * folder; `none` — no token, so publications are not followed by a cache refresh even when the
   * installation has a cache. Absent from older servers.
   */
  cachePurgeToken?: 'variable' | 'generated-file' | 'none';
  /** Resolved addresses (real server; null when the site cannot be resolved). */
  addresses?: SiteAddresses | null;
  /** Local binding file status (state dir ↔ bucket ↔ site id). */
  binding: { status: 'bound' | 'unbound' | 'mismatch' | 'unreadable'; message?: string };
  /** Fields the server refuses to change for this site (§4: id, storage.endpoint, storage.bucket, stateDir). */
  boundFields: string[];
  restartHints: string[];
  sources: SourceView[];
  /** Real server: page-identity ledger summary. */
  identity?: IdentitySummary;
  /** Real server: site-level source diagnostics (absent in the fixture API). */
  diagnostics?: SiteDiagnostic[];
  problem?: SiteProblem;
}
