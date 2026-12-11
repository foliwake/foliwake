// `git-markdown` — Foliwake content-source plugin, written for the
// engine-owned draft Git acquisition API. Package entry: the registry
// imports this module and calls createPlugin(). The plugin never connects,
// spawns or clones anything itself; Git bytes come from the engine through
// ctx.requestRepository() / op.repository, Drive art (`driveImages`) through
// the engine's approved op.fetch.
import type { SourcePlugin } from 'foliwake/plugin-api';

import { buildPlugin, descriptor, GIT_MARKDOWN_ID, GIT_MARKDOWN_NORMALIZATION } from './lib/plugin.js';

export { descriptor, GIT_MARKDOWN_ID, GIT_MARKDOWN_NORMALIZATION };

/**
 * The plugin. `options.settle` changes how a Drive image still being saved is downloaded again
 * (attempts and pause; default 3 downloads, 4 s apart): a test seam, the registry passes nothing.
 */
export function createPlugin(options?: Parameters<typeof buildPlugin>[0]): SourcePlugin {
  return buildPlugin(options);
}
