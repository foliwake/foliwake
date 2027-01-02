// Parts of a stored publisher intent (db.ts PublishIntent) that other modules name on their own: the
// source snapshots an operation was pinned with, the version a publication was reviewed against, the
// pages a preview left out, and what an operation records of redirects and of sitemaps.
import type { LeftOutReport } from '@foliwake/release-formats/language-changes';
import type { LookupVersionId } from '@foliwake/release-formats/lookups';

import type { Digest } from '../shared/canonical.js';
import type { LookupChoice } from './lookup-code.js';
import type { LookupState } from './lookup-moves.js';
import type { OmissionGroup } from './redirect-review.js';
import type { RedirectReport, RedirectSelection } from './redirect-steps.js';
import type { SitemapReport } from './sitemap-report.js';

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

/** What an operation records of lookups, the public parts of collections (releases-delivery.md §3.10). */
export interface LookupIntent {
  /** The collections the request names: a preview renews their lookups, a publication takes them live. */
  collections?: string[];
  /** The versions this operation brings, by collection: derived by a preview, or taken from the reviewed one. */
  lookups?: Record<string, LookupState>;
  /** What the release it started from had of each named collection: live's, or the updated preview's; null: none. */
  lookup_base?: Record<string, LookupState | null>;
  /** Preparing a migration: a lookup that is not named is live's data under the new code, or refuses it. */
  keeps_live_lookups?: true;
  /** What is to be known of the lookups; told with the result. */
  lookup_notes?: string[];
  /** What the prepared release newly names; looked at again before each live write. */
  lookup_objects?: LookupObjects[];
  withdrawal?: LookupWithdrawal;
}

/** Versions of a lookup that live answers 410 for from the commit on, or with `undo` answers again. */
export interface LookupWithdrawal {
  collection: string;
  versions: LookupVersionId[];
  undo: boolean;
}

/** What a release newly names for one lookup. */
export interface LookupObjects {
  name: string;
  history: Digest;
  /** The version it makes current. */
  current?: LookupChoice;
}

/** The sitemap facts of an operation: read once when it is created, so a restart or a rebase builds with the same. */
export interface SitemapIntent {
  /**
   * The origin of the site's live address (`liveUrl`), for the sitemap of site.yaml. Absent: none was configured, or an
   * intent from before it; no such sitemap is built then.
   */
  live_origin?: string;
  /**
   * The manifest the prepared release names (null: it has no files), looked at before the commit is sent with the
   * rules of its code. Absent: its code asks for no sitemap.
   */
  sitemap_manifest?: Digest | null;
  /** What the operation answers of the sitemap, when the code asks for one. */
  sitemap_report?: SitemapReport;
  /** The pages that `languages` of the code leaves out of their groups, by place and reason; absent: none. */
  language_report?: LeftOutReport;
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
