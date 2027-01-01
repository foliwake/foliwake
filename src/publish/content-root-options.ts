// What a publisher is told of the content it pins (publisher-types.ts PublisherOptions): where the content root is,
// what it is made of, and how much of it is known without looking (snapshot.ts).
import type { KnownFiles } from '../content/known-files.js';
import type { PageMapper } from '../content/page-mapping.js';

export interface ContentRootOptions {
  /** Absolute content root (default `<cwd>/content`). */
  contentRoot?: string;
  /** Source directories of a combined content root (src/publish/snapshot.ts). */
  sourceRoots?: readonly string[] | null;
  /**
   * F2: the folder of pins of an immutable content root (selected snapshots), where it is mounted and not copied
   * (src/publish/snapshot.ts); null: copied into the system temp folder.
   */
  pinWithLinks?: string | null;
  /** What is known of an immutable content root's files (src/content/known-files.ts); absent: it is listed. */
  known?: KnownFiles | null;
  /** The path mappings of the content root's sources (src/publish/snapshot.ts `mapper`); absent: none. */
  mapper?: PageMapper | null;
}
