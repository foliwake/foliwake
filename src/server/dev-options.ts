// The options of the local development server (server.ts, which re-exports them).
import type { AssetSource, DraftsFolder } from '../catalog/index.js';
import type { DevCollections } from '../collections/dev-inputs.js';
import type { PageMapper } from '../content/page-mapping.js';
import type { DataSettings } from '../files/kinds.js';
import type { ReloadHub } from './dev-reload.js';

/** createDevServer() options; `cwd` is the working directory served. */
export interface DevServerOptions {
  cwd: string;
  redirectReading?: import('../collections/reading.js').CollectionReading;
  /** Absolute content root (default `<cwd>/content`). */
  contentRoot?: string;
  /** The path mappings of the content root's sources (buildSite `mapper`); absent: none. */
  mapper?: PageMapper | null;
  /** The source IDs of a combined multi-source root (buildSite `sourceRoots`); absent: one root. */
  sourceRoots?: readonly string[] | null;
  lang?: string;
  log?: (text: string) => void;
  /** Dev auto-reload: serves its event stream and client and injects the client into every HTML response. */
  reload?: ReloadHub;
  /** The site's data setting: data links are checked and their files served (dev-data.ts). Absent: none. */
  data?: DataSettings | null;
  /** The site's collections (setting `collections`): references resolved as `page check` does them. Absent: none. */
  collections?: DevCollections | null;
  /** Who answers about items of the media catalog (dev-assets.ts); absent: a page that names one is an error. */
  assetSource?: AssetSource | null;
  /** Where the drafts of pictures are; absent: the usual place below `cwd`. */
  drafts?: DraftsFolder | undefined;
  /** Keep the built site until a file it was built from changes (`--watch`). Default: build it for every request. */
  keepSite?: boolean;
}

/** Options of `foliwake dev --watch` (browser auto-reload). */
export interface LiveReloadOptions {
  /** quiet window merging several saves into one reload (default 200 ms) */
  debounceMs?: number;
  /**
   * Code watching backend: true = stat polling, false = native fs.watch events
   * (`--watch-polling` / `--no-watch-polling`). Absent: FOLIWAKE_WATCH_POLLING,
   * then the platform default (polling on macOS). See resolveWatchPolling.
   */
  polling?: boolean;
  /** polling interval for local code roots (including editor/) (default 1000 ms; polling only) */
  codePollingIntervalMs?: number;
}

/** startDevServer() options. */
export interface StartDevServerOptions extends DevServerOptions {
  port?: number;
  /** Re-validate after file changes (file source with periodic rescans). */
  watch?: boolean;
  rescanIntervalMs?: number;
  /** `--watch`: reload open browser pages after local changes (implies `watch`). */
  liveReload?: boolean | LiveReloadOptions;
}
