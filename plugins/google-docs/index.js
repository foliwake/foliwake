// `google-docs` — Foliwake content-source plugin (API v1).
// Reads normal Google Docs documents read-only and converts them to Foliwake
// Markdown. Written only against `foliwake/plugin-api`: its types (erased) and,
// at run time, only its two rate-limit constants (DEFAULT_RATE_LIMIT_BACKOFF_MS,
// MAX_REPORTED_RETRY_AFTER_MS). `foliwake` is a peer dependency: the deployment
// that installs this package provides it (as for the fixture plugins).
//
// Package entry: exports `descriptor` and `createPlugin()`.
import { CREDENTIALS, SCOPES } from './src/auth.js';
import { NORMALIZATION_VERSION, createSession } from './src/session.js';
import { configSchema, normalizeSettings, validateSettings } from './src/settings.js';

/** @typedef {import('foliwake/plugin-api').PluginDescriptor} PluginDescriptor */
/** @typedef {import('foliwake/plugin-api').SourcePlugin} SourcePlugin */

export const GOOGLE_DOCS_ID = 'google-docs';
export { NORMALIZATION_VERSION };

/** @type {PluginDescriptor} */
export const descriptor = {
  id: GOOGLE_DOCS_ID,
  displayName: 'Google Docs',
  packageVersion: '0.1.0', // the registry records the installed package.json version
  apiVersion: 1,
  normalizationVersion: NORMALIZATION_VERSION,
  configSchema,
  credentialSchema: [
    { name: CREDENTIALS.serviceAccountKey, label: 'Service-account JSON key', required: false, description: `auth "service-account": the whole JSON key file of a Google Cloud service account. The folder or documents must be shared with its e-mail address (Viewer). Requested scopes: ${SCOPES.join(' ')}.` },
    { name: CREDENTIALS.oauthClientId, label: 'OAuth client ID', required: false, description: 'auth "oauth-refresh-token": the OAuth client ID the refresh token was issued to.' },
    { name: CREDENTIALS.oauthClientSecret, label: 'OAuth client secret', required: false, description: 'auth "oauth-refresh-token": the OAuth client secret (when the client type has one).' },
    { name: CREDENTIALS.oauthRefreshToken, label: 'OAuth refresh token', required: false, description: `auth "oauth-refresh-token": a refresh token granted for exactly ${SCOPES.join(' and ')} (read-only). Broader grants are refused.` },
  ],
  capabilities: { readMode: 'observed-current', media: true, originKinds: ['element'], preservesLayout: false },
  help: {
    summary: 'Reads Google Docs documents (read-only) from a Drive folder or an explicit document list and converts them to pages. Authors write normal documents; each page is mapped to its site path in the source settings.',
    links: [
      { label: 'Google Docs API: documents.get', url: 'https://developers.google.com/workspace/docs/api/reference/rest/v1/documents/get' },
      { label: 'Google Docs API: work with tabs', url: 'https://developers.google.com/workspace/docs/api/how-tos/tabs' },
      { label: 'Using OAuth 2.0 for server-to-server applications', url: 'https://developers.google.com/identity/protocols/oauth2/service-account' },
    ],
    supported: [
      'Title and Heading 1–6 paragraphs (exactly one Title or Heading 1 per page)',
      'Normal paragraphs with bold, italic and soft line breaks',
      'Links to http, https, mailto and tel addresses',
      'Bulleted and numbered lists, nested',
      'Horizontal lines',
      'Inline images (JPEG, PNG, GIF, WebP, AVIF); alt text from the image\'s alt-text description or title',
      'Component tables: first row "component" | <name>; each further row <field> | <value>, fields named like title, image, image.alt or items.2.answer',
      'One tab per page, selected explicitly when a document has several tabs',
      'Pending suggestions are never published (the document is read with all suggestions rejected)',
    ],
    unsupported: [
      'Ordinary data tables, merged cells and nested tables (error)',
      'Drawings, equations, footnotes, smart chips (people, dates, rich links, dropdowns), linked charts and floating images (error)',
      'Links to headings, bookmarks or tabs (published as text, warning)',
      'Fonts, colours, underline, strikethrough, alignment, page and column breaks, headers, footers and the table of contents (dropped, warning)',
      'Comments (never read) and document edits (the plugin is read-only)',
      'Subfolders of the configured folder and Drive shortcuts',
    ],
  },
};

/** @returns {SourcePlugin} */
export function createPlugin() {
  return {
    descriptor,
    validateConfig(settings) {
      return validateSettings(settings);
    },
    async create(settings, ctx) {
      const checked = validateSettings(settings);
      if (!checked.ok) throw new Error(`google-docs: invalid settings (${checked.diagnostics.map((d) => d.field).join(', ')})`);
      return createSession(normalizeSettings(settings), ctx);
    },
  };
}
