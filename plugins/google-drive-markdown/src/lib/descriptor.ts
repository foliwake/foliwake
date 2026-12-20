// The descriptor of the google-drive-markdown plugin: identity, configuration and credential schemas,
// capabilities and help texts the engine and the dashboard show. The one Google scope it requests
// (SCOPES) is named in the credential texts.
import { CREDENTIALS, SCOPE_DRIVE_READONLY } from '@foliwake/google-docs/auth';
import type { PluginDescriptor } from 'foliwake/plugin-api';

import { DOWNLOADS_AT_ONCE, GOOGLE_DRIVE_MARKDOWN_ID, GOOGLE_DRIVE_MARKDOWN_NORMALIZATION } from './policy.js';
import { configSchema } from './settings.js';

/**
 * The one scope this connector requests: read-only file contents (alt=media needs more than
 * drive.metadata.readonly).
 */
export const SCOPES = Object.freeze([SCOPE_DRIVE_READONLY]);

const credentialSchema: PluginDescriptor['credentialSchema'] = [
  {
    name: CREDENTIALS.serviceAccountKey,
    label: 'Service-account JSON key',
    required: false,
    description:
      'auth "service-account": the whole JSON key file of a Google Cloud service account. ' +
      `Share the Drive folder with its e-mail address (Viewer). Requested scope: ${SCOPES.join(' ')}.`,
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
    description:
      `auth "oauth-refresh-token": a refresh token granted for ${SCOPES.join(' ')} (read-only). ` +
      'Broader grants are refused.',
  },
];

const help: PluginDescriptor['help'] = {
  summary:
    'Reads Foliwake Markdown files and their images from a Google Drive folder and its subfolders (read-only), ' +
    'for example a folder authors edit with Drive for desktop. Folder structure is kept, so relative image ' +
    'references work.',
  links: [
    {
      label: 'Drive API: files.list',
      url: 'https://developers.google.com/workspace/drive/api/reference/rest/v3/files/list',
    },
    {
      label: 'Drive API: download files',
      url: 'https://developers.google.com/workspace/drive/api/guides/manage-downloads',
    },
    {
      label: 'Using OAuth 2.0 for server-to-server applications',
      url: 'https://developers.google.com/identity/protocols/oauth2/service-account',
    },
  ],
  supported: [
    'Foliwake Markdown files (*.md) with front matter (id, path, title) and component fences, ' +
      'in the folder and its subfolders',
    'Local raster images (jpg, jpeg, png, gif, webp, avif) referenced relative to the page, e.g. images/road.jpg',
    'Folders in My Drive and in shared drives; ' +
      'authentication with a service account or an OAuth refresh token (drive.readonly)',
    'With docs "read" (and identity file-id): Google Docs documents, one tab each, ' +
      'as the page file of their name (a document "ru" is "ru.md"); images inserted in a document are part of it',
    'Google Sheets that a site collection names (by their path in the folder, e.g. Data/Events): ' +
      'read as tables, never as pages; the drive.readonly grant covers them',
    'Table files (.csv, .json, .jsonl) that a site collection names (by their path in the folder, ' +
      'e.g. data/events.csv): read as tables, never as pages or images',
  ],
  unsupported: [
    'Google Docs documents with docs "skip" (the default), Sheets and other Google-native files ' +
      '(skipped with a warning)',
    'A Google Docs document and a Markdown file with the same name in one folder (an error of both pages)',
    'Drive shortcuts (never followed; skipped with a warning, an image a page references through one is an error)',
    'Two files or folders with the same name in one folder (Drive allows it; the sync is refused until one is renamed)',
    'Files and folders whose names start with "." (not read, e.g. .obsidian; a hidden image a page needs is an error)',
    'Obsidian wiki links and embeds ([[page]], ![[image.png]]): use standard Markdown links and images',
    'Other file types (skipped with a warning) and writing to Drive (the connector is read-only)',
  ],
};

export const descriptor: PluginDescriptor = {
  id: GOOGLE_DRIVE_MARKDOWN_ID,
  displayName: 'Google Drive folder (Markdown)',
  packageVersion: '0.1.0', // the registry records the version from package.json
  apiVersion: 1,
  normalizationVersion: GOOGLE_DRIVE_MARKDOWN_NORMALIZATION,
  configSchema,
  credentialSchema,
  capabilities: {
    readMode: 'observed-current',
    media: true,
    originKinds: ['file', 'element'],
    preservesLayout: true,
    concurrentReads: DOWNLOADS_AT_ONCE,
    // An items scope of Google Docs documents (file-ID identity) is listed by ID, not by listing the folder.
    scopedListing: true,
    // Markdown files carry any dialect as written; documents are converted to blocks-v3 (block tables, slides).
    dialects: ['blocks-v3'],
    // Google Sheets of the folder that a site's collections name (readTable); table files need no capability.
    tables: true,
  },
  help,
};
