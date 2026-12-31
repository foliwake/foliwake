// Fields of a site release record that are objects of their own (contract §3.3), beside records.ts.
import type { Digest } from '../canonical.js';

/** Operation kinds recorded on site releases (`preview` for the preview channel). */
export type SiteReleaseOperationKind =
  'content_publish' | 'unpublish' | 'code_release' | 'rollback_full' | 'rollback_code' | 'preview' | 'site_migration';

/** The verified repository binding of a pinned revision. */
export interface SourceRepository {
  mode: 'remote' | 'local';
  identity: string;
}

/** A single private table. The format selects the object layout and its reader. */
export interface RedirectManifest {
  format: 'foliwake-redirects/1';
  digest: Digest;
  rows: number;
  bytes: number;
}

/**
 * One query index of a site release (docs/contracts/releases-delivery.md): the
 * digest of the immutable object `<prefix>indexes/sha256/<hex>`, its row count
 * and its columns (`path` first, then the declared properties).
 */
export interface IndexManifestEntry {
  digest: Digest;
  rows: number;
  columns: string[];
}

/**
 * The sitemap of a site release (query-index.md §3): the digest of the
 * immutable object `<prefix>sitemaps/sha256/<hex>`, the canonical origin its
 * URLs were built with (pinned at preparation), the number of URLs, and the path it is served at when
 * query.yaml names one other than `/sitemap.xml` (absent: `/sitemap.xml`).
 */
export interface SitemapManifestEntry {
  digest: Digest;
  origin: string;
  urls: number;
  target?: string;
}

/** What a site release serves beside its pages: files of their own, named here by their digests. */
export interface SiteReleaseFiles {
  /** Private exact redirects. An older release with no manifest has no redirects. */
  redirects?: RedirectManifest;
  /**
   * Query indexes by target path (query-index.md §2), built with the release
   * (a full rollback copies them). Absent: the code release has no query.yaml,
   * or the release predates query indexes; its index routes answer 404.
   */
  indexes?: Record<string, IndexManifestEntry>;
  /** The sitemap (query-index.md §3); absent: none was built (no sitemap configured, no origin, or an older release). */
  sitemap?: SitemapManifestEntry;
}

/**
 * The eligibility field of a site release: exactly one of its two forms, a root or the reason there is none.
 * Declared here by shape, because this package cannot import `@foliwake/eligibility`, which depends on it.
 * That package's `EligibilityField` must equal it exactly; a type test there holds them together.
 */
export type SiteReleaseEligibility =
  | { epoch: number; root: Digest; unindexed?: never }
  | { epoch: number; unindexed: 'overflow' | 'damaged_base'; root?: never };
