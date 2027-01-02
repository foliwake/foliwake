// API types: `operations.recover` and the part of `sites.status` that says what recovery would settle.
import type { CoreOperation } from './core';

/** What recovery did (`operations.recover`, src/core/operations/router.ts `recoverySchema`): the part shown. */
export interface RecoveryAnswer {
  site: string;
  /** The operations it settled or brought up to date, as they are now. */
  operations: CoreOperation[];
  engine: {
    /** Interrupted commits of the engine it settled. */
    interrupted: number;
    branches: number;
    cacheRefresh: {
      state: 'done' | 'pending';
      processed: number;
      pending: number;
      held: number;
      reason: string | null;
    };
    live: { generation: number; siteRelease: string } | null;
  };
}

/** One operation of the engine: a commit and what became of it (`sites.status`). */
export interface EngineOperation {
  operation_id: string;
  kind: string;
  state: string;
  pages: string[];
  created_at: string;
  message: string | null;
  generation: number | null;
  site_release: string | null;
  /** A rollback: the site or code release asked for. */
  rollback_to: string | null;
  code_release: string | null;
  source_revision: string | null;
  /** An open write of live that brings other redirects (absent: it does not, or an older server). */
  redirects?: true;
  /** The collections it publishes, or whose versions it withdraws. */
  collections?: string[];
}

export interface EngineStatus {
  site: string;
  live: { generation: number; site_release: string } | null;
  operations: EngineOperation[];
}
