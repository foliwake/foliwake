// `drupal` — Foliwake content-source plugin (API v1). Reads published Drupal `article` nodes read-only
// through core JSON:API, converts their `basic_html` body to Foliwake Markdown and generates one article
// list page per language. Written only against `foliwake/plugin-api` (types, erased at run time); no
// engine module is imported at run time, and every request goes through the engine's approved fetch
// (`op.fetch`). Package entry: exports `descriptor` and `createPlugin()`.
import type { SourcePlugin } from 'foliwake/plugin-api';

import { DRUPAL_ID, descriptor } from './lib/descriptor.js';
import { NORMALIZATION_VERSION, createSession } from './lib/session.js';
import { normalizeSettings, validateSettings } from './lib/settings.js';

export { DRUPAL_ID, NORMALIZATION_VERSION, descriptor };

/** The error create() throws for settings validateConfig refuses (the fields it names). */
function invalidSettings(diagnostics: Array<{ field: string }>): Error {
  const fields = diagnostics.map((d) => d.field).join(', ');
  return Object.assign(new Error(`drupal: invalid settings (${fields})`), { code: 'SOURCE_CONFIG_INVALID' });
}

export function createPlugin(): SourcePlugin {
  return {
    descriptor,
    validateConfig(settings) {
      return validateSettings(settings);
    },
    async create(settings, ctx) {
      const checked = validateSettings(settings);
      if (!checked.ok) throw invalidSettings(checked.diagnostics);
      return createSession(normalizeSettings(settings), ctx);
    },
  };
}
