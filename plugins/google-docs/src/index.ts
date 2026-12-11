// `google-docs` — Foliwake content-source plugin (API v1): reads normal Google Docs documents read-only and
// converts them to Foliwake Markdown. Package entry: exports `descriptor` and `createPlugin()`. Written only
// against `foliwake/plugin-api` (a peer dependency): its types and two rate-limit constants at run time.
import type { SourcePlugin } from 'foliwake/plugin-api';

import { NORMALIZATION_VERSION } from './session.js';
import { createSession } from './session.js';
import { descriptor, GOOGLE_DOCS_ID } from './descriptor.js';
import { normalizeSettings, validateSettings } from './settings.js';

export { descriptor, GOOGLE_DOCS_ID, NORMALIZATION_VERSION };

/** The plugin: settings validation and sessions. */
export function createPlugin(): SourcePlugin {
  return {
    descriptor,
    validateConfig(settings) {
      return validateSettings(settings);
    },
    async create(settings, ctx) {
      const checked = validateSettings(settings);
      if (!checked.ok) {
        const fields = checked.diagnostics.map((d) => d.field).join(', ');
        throw new Error(`google-docs: invalid settings (${fields})`);
      }
      return createSession(normalizeSettings(settings), ctx);
    },
  };
}
