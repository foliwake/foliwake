// The state of a git-markdown session: the pinned folder of the session (Index), its page candidates
// (PageItem) and one scan over it (Scan). A session pins one commit; every scan of it reads that commit.
import type { Origin, RepositoryEntry, RepositoryPin } from 'foliwake/plugin-api';

import type { ArtKeys } from './art-keys.js';
import type { DriveImages } from './drive-images.js';

/** Why an item, image or operation cannot be served, as a diagnostic's parts. */
export type ItemProblem = { code: string; message: string; fix: string | null };

export type PageItem = {
  nativeId: string;
  /** Folder-relative path exactly as in the Git tree (the `document`). */
  path: string;
  /** Repository-relative path (author-facing origin). */
  file: string;
  /** Set for an item that can only be an error result. */
  problem: ItemProblem | null;
  /** The Markdown bytes (fingerprints.ts); null for an item with a problem. */
  bytes: Uint8Array | null;
};

/** The session's pinned folder (one commit per session). */
export type Index = {
  pin: RepositoryPin;
  /** Every entry, byte-exact path → entry. */
  byPath: Map<string, RepositoryEntry>;
  collectionDocuments: Map<string, RepositoryEntry>;
  /** Folder-relative gitlink paths. */
  submodules: string[];
  /**
   * Every page candidate of the pinned folder, in Git tree order (never truncated:
   * a scoped scan must be able to answer any requested native ID).
   */
  pages: PageItem[];
};

export type Scan = {
  index: Index;
  /** Listed items (one per native ID). */
  items: PageItem[];
  byNativeId: Map<string, PageItem[]>;
  /** Media handle → (native ID → where the page references it). */
  handles: Map<string, Map<string, Origin>>;
  /** The media handles of data files, records, sidecars and companions (always read from Git). */
  data: Set<string>;
  /** SessionContext `dataExtensions` (the site's data files), or null without them. */
  dataExtensions: readonly string[] | null;
  /** SessionContext `ignoresPath`: a document the source's path mappings leave out. */
  ignoresPath: (path: string) => boolean;
  /** SessionContext `tableFiles`: collection inputs, never offered as a page's data file. */
  tableFiles: readonly string[];
  /** The Drive art folder of this scan, or null without `driveImages`. */
  art: DriveImages | null;
  /** The art keys of this scan (`art:<key>`), or null without `driveImages`. */
  keys: ArtKeys | null;
};
