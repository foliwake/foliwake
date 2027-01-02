// API types: `channels.rollbackChanges`.

/** What a rollback would change on live now (`channels.rollbackChanges`, src/operations/rollback-changes.ts). */
export interface RollbackChanges {
  /** The live release it was compared with: the rollback's `expect.live`. */
  live: string;
  to: string;
  code: { changes: boolean; live: string; to: string };
  pages: RollbackPageChange[];
  /** The collections whose records go back too (absent: none). */
  collections?: string[];
  /** The pages of their own live serves after it (absent from older servers). */
  pagesAfter?: number;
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

/** Where a rollback goes: a release, or the one before a release (the live one before a publication). */
export type RollbackTarget = { to: string } | { before: string };
