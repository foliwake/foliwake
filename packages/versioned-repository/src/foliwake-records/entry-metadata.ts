// The page metadata of a content entry (contract §3.1), with the data files a page links.

/** One stored file of a page's data (contract §3.1). No storage key: it is derived from sha256 and ext. */
export interface EntryStoredFile {
  /** 64 lowercase hex: the sha256 of the bytes as stored. */
  sha256: string;
  /** The stored copy's extension, without the dot (`geojson`, `mp3`, `zip`). */
  ext: string;
  /** The kind of the registry (`geojson`, `audio`, `text`) or the companion kind (`shapefile-zip`). */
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
   * Only on a page with `embed` components (content-components.md §4.9): the player origins of their video
   * services, sorted, each once. A live page under the strict policy allows frames from these origins only
   * (release-formats page-csp.ts). Other entries keep their digests.
   */
  embed_origins?: string[];
  /**
   * Page fields: the open front matter keys of the page (content-components.md §2.2), each a text or a
   * list of texts. Only on an entry of a page that has some, so other entries keep their digests.
   */
  fields?: Record<string, string | string[]>;
  /** The URL of the page image (front matter `image`, its largest variant); only on a page that names one. */
  image?: string;
  /**
   * The data files the page links (contract §3.1), by source-relative path; only on a page that links some, so
   * other entries keep their digests. No storage key: it is derived from `sha256` and `ext` (`media/<sha256>.<ext>`
   * under the channel's prefix), so a preview entry and its live copy carry the same record.
   */
  files?: Record<string, EntryDataFile>;
}
