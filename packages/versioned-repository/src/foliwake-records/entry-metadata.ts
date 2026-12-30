// The page metadata of a content entry (contract §3.1), with the data files a page links.

/** One stored file of a page's data (contract §3.1). No storage key: it is derived from sha256 and ext. */
export interface EntryStoredFile {
  /** 64 lowercase hex: the sha256 of the bytes as stored. */
  sha256: string;
  /** The stored copy's extension, without the dot (`geojson`, `mp3`, `zip`). */
  ext: string;
  /** The kind of the registry (`geojson`, `audio`, `text`, `indexed`) or the companion kind (`shapefile-zip`). */
  kind: string;
  /** Its content type. */
  type: string;
  bytes: number;
}

/** A data file of a page and the companion files prepared next to it in the same source. */
export interface EntryDataFile extends EntryStoredFile {
  /** GeoJSON only: how many features the file holds. */
  features?: number;
  /** Prepared companion files, with their source-relative names; only when the file has some. */
  companions?: Array<EntryStoredFile & { name: string }>;
  /**
   * Only when the bytes came through a pointer file (file-layer §4) and not inside the snapshot: the engine sets it
   * from its own resolution, for accounting (`files.maxReleaseBytes` counts only files without it). Delivery,
   * rollback and pull treat both alike.
   */
  pointer?: true;
}

/** The stored file of a bound catalog version. */
export interface EntryAssetVersion {
  sha256: string;
  /** Without the dot. */
  ext: string;
  kind: string;
  bytes: number;
  class: 'media' | 'private';
  /** Only of the kind `file`: the extension the author's file had, without the dot. */
  original?: string;
}

/** One size of the page image. */
export interface EntryImageCandidate {
  width: number;
  url: string;
}

/**
 * Page metadata of a content entry; `lang` only when the page declares one. `blocks` only on pages that use site
 * blocks: the signature of each site block definition the page was compiled with. `template` only on pages that
 * name one. `compiled_with` on both kinds: the code release the page was compiled against. `authoring`: the
 * effective dialect, null for none, on every entry. `image_cdn` only on an entry whose images a CDN resizes (site
 * setting `media.resize: "cdn"`): the CDN origin its srcset URLs use (@foliwake/release-formats/media-urls); other
 * entries keep their digests.
 */
export interface ContentEntryMetadata {
  /**
   * Preview only: soft-check problem codes (BLOCKS_*) of a block shown as a problem box; a release refuses such an
   * entry.
   */
  problems?: string[];
  title: string | null;
  description: string | null;
  components: string[];
  lang?: string;
  template?: string;
  blocks?: Record<string, string>;
  /**
   * Only on pages with inline references (content-components.md §3.7): the signature of each
   * reference table used, by kind.
   */
  references?: Record<string, string>;
  compiled_with?: string;
  authoring?: string | null;
  image_cdn?: string;
  /**
   * Page fields: the open front matter keys of the page (content-components.md §2.2), each a text or a
   * list of texts. Only on an entry of a page that has some, so other entries keep their digests.
   */
  fields?: Record<string, string | string[]>;
  /** The URL of the page image, its largest variant; only on a page that names one or got one from its body. */
  image?: string;
  /**
   * The candidates of the page image, widths ascending: the engine's own files, or the URLs of the CDN that resizes
   * the images of the page (`image_cdn`). On every entry with `image` that was compiled since the field exists.
   */
  image_srcset?: EntryImageCandidate[];
  /**
   * The data files the page links (contract §3.1), by source-relative path; only on a page that links some, so
   * other entries keep their digests. No storage key: it is derived from `sha256` and `ext` (`media/<sha256>.<ext>`
   * under the channel's prefix), so a preview entry and its live copy carry the same record. A file of the media
   * catalog that the page links is one more, under `asset:~<item id>@<n>` (media-catalog.md §7.2).
   */
  files?: Record<string, EntryDataFile>;
  /**
   * Only on a page that references entities (structured-content.md §6.3): the collection versions it was rendered
   * from, and the digest of its private uses record. Other entries keep their digests.
   */
  entities?: { versions: Record<string, string>; uses: string };
  /**
   * Only on a page that names items of the media catalog (media-catalog.md §7.1): the item versions it was built with,
   * by `<item id>@<n>`, and the digest of its private uses record. An original (class `private`) is named here only,
   * never in `media` or `files`.
   */
  assets?: { versions: Record<string, EntryAssetVersion>; uses: string };
}
