// `google-drive-markdown` — Foliwake content-source plugin (API v1): Foliwake
// Markdown files and images from a Google Drive folder, read-only. Package
// entry: the registry imports this module and calls createPlugin().
// Google authentication, the approved-fetch wrapper and Drive access are the
// google-docs connector's (`@foliwake/google-docs/auth`, `/http`, `/secrets`,
// `/drive`); see lib/plugin.js.
import {
  GOOGLE_DRIVE_MARKDOWN_ID,
  GOOGLE_DRIVE_MARKDOWN_NORMALIZATION,
  buildPlugin,
  descriptor,
} from './lib/plugin.js';

export { descriptor, GOOGLE_DRIVE_MARKDOWN_ID, GOOGLE_DRIVE_MARKDOWN_NORMALIZATION };

/**
 * The plugin. `options.settle` changes how a file still being saved is read again (attempts and
 * pause; default 3 downloads, 4 s apart): a test seam, the registry passes nothing.
 * @param {Parameters<typeof buildPlugin>[0]} [options]
 * @returns {import('foliwake/plugin-api').SourcePlugin}
 */
export function createPlugin(options) {
  return buildPlugin(options);
}
