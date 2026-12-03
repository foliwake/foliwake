// API types: site status. Re-exported by ../types.ts.

// ------------------------------------------------------------------ status

export interface ReleasePointer {
  release: string;
  codeRelease: string;
  /** Code release's source revision, when recorded. */
  sourceRevision?: string;
  at?: string;
}

export interface BranchPreview {
  branch: string;
  codeRelease: string | null;
  /** Full URL including scheme when the transport is known; null when not prepared. */
  previewUrl: string | null;
  /** The transport may be unknown (no TLS info) — then the UI does not claim a working link. */
  transport?: 'https' | 'http' | 'unknown';
}

/** `GET /api/sites/:id/status`. The field names are assumed. */
export type SiteStatus =
  | {
      available: true;
      live: ReleasePointer | null;
      preview: ReleasePointer | null;
      defaultBranch: string;
      branches: BranchPreview[];
      /**
       * Real server: `default-only` — `branches` holds the
       * default branch only (no bucket listing); the UI labels it
       * “Default branch” and never presents it as a full list. Absent = full list.
       */
      branchScope?: 'default-only' | 'all';
    }
  | { available: false; reason: string };
