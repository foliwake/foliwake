// Parts of a stored publisher intent (db.ts PublishIntent) that other modules name on their own: the
// source snapshots an operation was pinned with, the version a publication was reviewed against, the
// pages a preview left out, and what an operation records of redirects.
import type { OmissionGroup } from './redirect-review.js';
import type { RedirectReport, RedirectSelection } from './redirect-steps.js';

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
  diagnostics: Array<{
    code: string;
    severity: 'error' | 'warning';
    line: number;
    message: string;
    fix: string | null;
  }>;
}

/** What an operation records of the redirects it prepares; PublishIntent has these fields. */
export interface RedirectIntent {
  /** Preview: the request asked to read the tables of redirects again. */
  refresh_redirects?: boolean;
  /** Live operation: the prepared release has other redirects than the live one it replaces (`true` only). */
  changes_redirects?: true;
  previous_redirects?: string;
  /** Prepared table version for recovery verification. Older intents used true. */
  redirect_activation?: true | number;
  redirect_urls?: string[];
  redirect_base?: string | null;
  redirect_requested?: true;
  redirect_omissions_digest?: string;
  redirect_occupied_digest?: string;
  redirect_omissions?: OmissionGroup[];
  redirect_report?: RedirectReport;
  redirect_selection?: RedirectSelection;
}
