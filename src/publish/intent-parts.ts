// Parts of a stored publisher intent (db.ts PublishIntent) that other modules name on their own: the
// source snapshots an operation was pinned with, the version a publication was reviewed against, and the
// pages a preview left out. Re-exported from db.ts.

/** The selected snapshot a snapshot-mode source's pages were read from. */
export interface SourceInput {
  snapshot: string;
  sequence: number;
  /** Upstream revision of the snapshot (commit SHA, Drive version…), when the plugin reports one. */
  revision: string | null;
  selected_at: string;
}

/** The version a publish request was reviewed against. */
export interface ExpectedVersion {
  /** The preview site release the reviewer saw (`sr_<32 hex>`). */
  preview: string;
  /**
   * The code the reviewer saw when they reviewed on a branch host (its `X-Publish-Expect`).
   * Absent: the pair the plain preview host shows.
   */
  code?: string;
  /** Optional: snapshot per source as shown to the reviewer (null: nothing selected). */
  sources?: Record<string, string | null>;
}

/** A page a preview left out, and why (its error diagnostics; none when only its id or body was missing). */
export interface SkippedPage {
  /** The page ID, or null when the file has none. */
  page: string | null;
  /** Content-root-relative file. */
  file: string;
  title: string | null;
  lang: string | null;
  path: string | null;
  diagnostics: Array<{ code: string; severity: 'error' | 'warning'; line: number; message: string; fix: string | null }>;
}

export interface RedirectIntent {
  refresh_redirects?: boolean;
  /** Live operation: the prepared release has other redirects than the live one it replaces (`true` only). */
  changes_redirects?: true;
  previous_redirects?: string;
  /** Required reader version for a retry. Older intents used true for version 1. */
  redirect_activation?: true | number;
  redirect_urls?: string[];
  redirect_base?: string | null;
  redirect_requested?: true;
  redirect_omissions_digest?: string;
  redirect_occupied_digest?: string;
  redirect_omissions?: import('./redirect-review.js').OmissionGroup[];
  redirect_report?: import('./redirect-steps.js').RedirectReport;
  redirect_selection?: import('./redirect-steps.js').RedirectSelection;
}
