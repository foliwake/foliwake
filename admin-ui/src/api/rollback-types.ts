// What `channels.rollbackChanges` answers (docs/contracts/release-diff.md). Re-exported by core.ts.
/** What a rollback would change on live now (`channels.rollbackChanges`, src/operations/rollback-changes.ts). */
export interface RollbackChanges {
  /** The live release it was compared with: the rollback's `expect.live`. */
  live: string;
  to: string;
  code: { changes: boolean; live: string; to: string };
  pages: RollbackPageChange[];
  /** The pages of their own on live now and after it; null: not known. */
  pagesNow: number | null;
  pagesAfter: number | null;
  /** Absent: neither version has any. `complete` false: not every change could be told. */
  redirects?: { changes: boolean; complete: boolean; total: number };
}

/** One page a rollback changes; `shared`: the header or footer of every page (absent from older servers). */
export interface RollbackPageChange {
  id: string;
  path: string;
  title: string | null;
  change: 'returns' | 'removed' | 'changed' | 'moved';
  livePath: string | null;
  shared?: 'header' | 'footer' | null;
}
