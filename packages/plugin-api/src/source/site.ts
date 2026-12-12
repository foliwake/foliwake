// What `readPage` (and `readItem`) receives about the site the page is for: its default dialect,
// the block definitions of its live code and its own hosts.
import type { SourceBlock } from './blocks.js';

export interface ReadPageSite {
  /**
   * The site's default dialect, for `imageReferences`: on `blocks-v3` pages metadata values are not
   * images. Absent or null: none.
   */
  authoringDefault?: string | null;
  /**
   * The block definitions of the live code (a plugin that writes `:::` blocks lays fields out by them).
   * Absent or null: none.
   */
  blocks?: readonly SourceBlock[] | null;
  /**
   * The site's own hosts (lower case, no port): its live hosts and aliases, its preview base host and the hosts of
   * its public addresses. A link to one of them is a link to the site itself, which a plugin may write as a root
   * path (`/lessons/x`). Absent or null: none.
   */
  siteHosts?: readonly string[] | null;
  /**
   * The site's data files are on (its `files` setting): a link with a path relative to the page that ends with one
   * of these extensions (lowercase, with the dot) names a data file the plugin offers as media, with its companion
   * record and companion files (`dataReferences` and `companionReferences` in plugin-helpers). Absent or null: data
   * files are off and such a link is an ordinary link.
   */
  dataExtensions?: readonly string[] | null;
}
