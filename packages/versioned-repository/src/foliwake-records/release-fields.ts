// Fields of a site release record that are objects of their own (contract §3.3), beside records.ts.
import type { Digest } from '../canonical.js';

/** Operation kinds recorded on site releases (`preview` for the preview channel). */
export type SiteReleaseOperationKind =
  | 'content_publish'
  | 'unpublish'
  | 'collection_withdraw'
  | 'code_release'
  | 'rollback_full'
  | 'rollback_code'
  | 'preview'
  | 'site_migration';

/** The operation that made a site release. */
export interface SiteReleaseOperation<Id extends string> {
  id: Id;
  kind: SiteReleaseOperationKind;
  pages: string[];
  /** The collections whose lookups it published, or whose versions it withdrew; absent: none. */
  collections?: string[];
  /** collection_withdraw: withdrawn versions are answered again. */
  undo?: true;
}

/** The verified repository binding of a pinned revision. */
export interface SourceRepository {
  mode: 'remote' | 'local';
  identity: string;
}

/** A single private table. The format selects the object layout and its reader. */
export interface RedirectManifest {
  format: 'foliwake-redirects/1' | 'foliwake-redirects/2';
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
 * The retired sitemap of query.yaml, in releases of older engines; no address serves it any more: the digest of the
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

/**
 * Why a site that asks for a sitemap has none: it has no live address, its rules (or a delivery that closes pages
 * without rules) close the sitemap, no page may be listed, or a rollback went on without it.
 */
export type SitemapNone = 'no-address' | 'closed' | 'no-pages' | 'off';

/**
 * The sitemap that `sitemap` in site.yaml asks for (releases-delivery.md §3.7): the live origin the release was made
 * with, where the index is, how many parts and addresses there are, and the digest of the manifest
 * `sitemap-manifests/sha256/<hex>`, which alone has the list. Every release of a site that asks has it; without files
 * (no address, no page to list, closed by its rules) it has no manifest and counts nothing.
 */
export interface SitemapFilesEntry {
  manifest?: Digest;
  /** Why there are no files; absent: there are. */
  none?: SitemapNone;
  /** Null: the site had no live address. */
  origin: string | null;
  target: string;
  parts: number;
  urls: number;
}

/**
 * The public part of one collection (releases-delivery.md §3.10), by the collection's name. `version` is the projection
 * of `source` by the code of this release; both are absent while nothing is current.
 */
export interface SiteReleaseLookup {
  /** The address without `.json`. */
  target: string;
  /** The private collection version: `cv_<64 hex>`. */
  source?: string;
  version?: `cp_${string}`;
  /** Live only: the object that lists every version that was live. Absent: none was. */
  history?: Digest;
}

/** What a site release serves beside its pages: files of their own, named here by their digests. */
export interface SiteReleaseFiles {
  /** Private redirect table or directory. An older release with no manifest has no redirects. */
  redirects?: RedirectManifest;
  /**
   * Query indexes by target path (query-index.md §2), built with the release
   * (a full rollback copies them). Absent: the code release has no query.yaml,
   * or the release predates query indexes; its index routes answer 404.
   */
  indexes?: Record<string, IndexManifestEntry>;
  /** The sitemap (query-index.md §3); absent: none was built (none configured, no origin, or an older release). */
  sitemap?: SitemapManifestEntry;
  /** The sitemap of site.yaml, built again for every release; absent: its code asks for none. */
  sitemap_files?: SitemapFilesEntry;
  /** Absent: the code has no lookup, and no earlier release had one. */
  lookups?: Record<string, SiteReleaseLookup>;
}

/**
 * The eligibility field of a site release: exactly one of its two forms, a root or the reason there is none.
 * Declared here by shape, because this package cannot import `@foliwake/eligibility`, which depends on it.
 * That package's `EligibilityField` must equal it exactly; a type test there holds them together.
 */
export type SiteReleaseEligibility =
  | { epoch: number; root: Digest; unindexed?: never }
  | { epoch: number; unindexed: 'overflow' | 'damaged_base'; root?: never };
