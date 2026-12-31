// Parts of a stored publisher intent (db.ts PublishIntent) that other modules name on their own: the
// source snapshots an operation was pinned with, the version a publication was reviewed against, and the
// pages a preview left out (re-exported from db.ts), and what its sitemaps are built with.
import type { Digest } from '../shared/canonical.js';
import type { WiderSitemap } from './sitemap-wider.js';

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

/** The sitemap facts of an operation: read once when it is created, so a restart or a rebase builds with the same. */
export interface SitemapIntent {
  /**
   * Query index sitemap (query-index.md §3): the canonical origin (null: none configured). Every (re)build of this
   * operation's site release uses it. Absent: an intent from before it (no sitemap).
   */
  sitemap_origin?: string | null;
  /**
   * The origin of the site's live address (`liveUrl`), for the sitemap of site.yaml. Absent: none was configured, or an
   * intent from before it; no such sitemap is built then.
   */
  live_origin?: string;
  /** A rollback: the wider sitemap its request agreed to (`WiderSitemap.accept`). */
  accept_wider_sitemap?: string;
  /** A rollback refused with SITEMAP_WIDER: what it would have shown. */
  wider_sitemap?: WiderSitemap;
  /** The manifest the prepared release names: its files are looked at before a commit is sent again. */
  sitemap_manifest?: Digest | undefined;
  /** A rollback from damaged code: why its release has no sitemap. */
  sitemap_off?: string;
}
