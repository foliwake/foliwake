// What the google-docs connector declares to the engine: its identity, the settings form, the credentials it
// may use, its capabilities and its help text (what authors can and cannot write in a document).
import type { CredentialField, PluginDescriptor, PluginHelp } from 'foliwake/plugin-api';

import { CREDENTIALS } from './credentials.js';
import { SCOPE_SPREADSHEETS, SCOPES } from './scopes.js';
import { NORMALIZATION_VERSION } from './session-read-page.js';
import { configSchema } from './settings-schema.js';

export const GOOGLE_DOCS_ID = 'google-docs';

const SERVICE_ACCOUNT_DESCRIPTION =
  'auth "service-account": the whole JSON key file of a Google Cloud service account. ' +
  'The folder or documents must be shared with its e-mail address (Viewer). ' +
  `Requested scopes: ${SCOPES.join(' ')}; to read Google Sheets also ${SCOPE_SPREADSHEETS}.`;
const REFRESH_TOKEN_DESCRIPTION =
  `auth "oauth-refresh-token": a refresh token granted for exactly ${SCOPES.join(' and ')} (read-only), ` +
  `and ${SCOPE_SPREADSHEETS} when a site collection reads a Google Sheet. Broader grants are refused.`;

const CREDENTIAL_SCHEMA: CredentialField[] = [
  {
    name: CREDENTIALS.serviceAccountKey,
    label: 'Service-account JSON key',
    required: false,
    description: SERVICE_ACCOUNT_DESCRIPTION,
  },
  {
    name: CREDENTIALS.oauthClientId,
    label: 'OAuth client ID',
    required: false,
    description: 'auth "oauth-refresh-token": the OAuth client ID the refresh token was issued to.',
  },
  {
    name: CREDENTIALS.oauthClientSecret,
    label: 'OAuth client secret',
    required: false,
    description: 'auth "oauth-refresh-token": the OAuth client secret (when the client type has one).',
  },
  {
    name: CREDENTIALS.oauthRefreshToken,
    label: 'OAuth refresh token',
    required: false,
    description: REFRESH_TOKEN_DESCRIPTION,
  },
];

const SUMMARY =
  'Reads Google Docs documents (read-only) from a Drive folder or an explicit document list and converts ' +
  'them to pages. Authors write normal documents; each page is mapped to its site path in the source settings.';

const HELP: PluginHelp = {
  summary: SUMMARY,
  links: [
    {
      label: 'Google Docs API: documents.get',
      url: 'https://developers.google.com/workspace/docs/api/reference/rest/v1/documents/get',
    },
    {
      label: 'Google Sheets API: spreadsheets.get',
      url: 'https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets/get',
    },
    {
      label: 'Google Docs API: work with tabs',
      url: 'https://developers.google.com/workspace/docs/api/how-tos/tabs',
    },
    {
      label: 'Using OAuth 2.0 for server-to-server applications',
      url: 'https://developers.google.com/identity/protocols/oauth2/service-account',
    },
  ],
  supported: [
    'Title and Heading 1–6 paragraphs (exactly one Title or Heading 1 per page)',
    'Normal paragraphs with bold, italic and soft line breaks',
    'Links to http, https, mailto and tel addresses',
    'Bulleted and numbered lists, nested',
    'Horizontal lines',
    "Inline images (JPEG, PNG, GIF, WebP, AVIF); alt text from the image's alt-text description or title",
    'Component tables: first row "component" | <name>; each further row <field> | <value>, ' +
      'fields named like title, image, image.alt or items.2.answer',
    'One tab per page, selected explicitly when a document has several tabs',
    'Pending suggestions are never published (the document is read with all suggestions rejected)',
    'Google Sheets in the folder that a site collection names (read-only; the connection then also needs ' +
      'spreadsheets.readonly, and the Google Sheets API enabled)',
  ],
  unsupported: [
    'Ordinary data tables, merged cells and nested tables (error)',
    'Drawings, equations, footnotes, smart chips (people, dates, rich links, dropdowns), ' +
      'linked charts and floating images (error)',
    'Links to headings, bookmarks or tabs (published as text, warning)',
    'Fonts, colours, underline, strikethrough, alignment, page and column breaks, headers, footers ' +
      'and the table of contents (dropped, warning)',
    'Comments (never read) and document edits (the plugin is read-only)',
    'Subfolders of the configured folder and Drive shortcuts',
  ],
};

export const descriptor: PluginDescriptor = {
  id: GOOGLE_DOCS_ID,
  displayName: 'Google Docs',
  packageVersion: '0.1.0', // the registry records the installed package.json version
  apiVersion: 1,
  normalizationVersion: NORMALIZATION_VERSION,
  configSchema,
  credentialSchema: CREDENTIAL_SCHEMA,
  capabilities: {
    readMode: 'observed-current',
    media: true,
    originKinds: ['element'],
    preservesLayout: false,
    tables: true,
  },
  help: HELP,
};
