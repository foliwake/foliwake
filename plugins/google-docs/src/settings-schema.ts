// The declarative settings schema of a Google Docs source (rendered and checked by the engine) and the ID
// patterns it shares with the semantic validation (settings.ts).
import type { ObjectSchema } from 'foliwake/plugin-api';

// Drive file IDs: URL-safe base64 alphabet. Tab IDs as Google returns them (e.g. "t.0", "t.kx3a9b").
export const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/;
export const TAB_ID = /^[A-Za-z0-9._-]{1,128}$/;
export const MAX_PAGES = 500;

const AUTH_DESCRIPTION =
  'service-account: a JSON key of a service account the folder/documents are shared with (Viewer). ' +
  'oauth-refresh-token: an OAuth client plus a refresh token a user granted for the read-only scopes.';
const FOLDER_DESCRIPTION =
  'Optional. The Google Docs directly in this folder are discovered (not recursive). ' +
  'Without it, exactly the documents named in "pages" are read.';
const UNMAPPED_DESCRIPTION =
  'With a folder: "error" (default) reports a document of the folder that has no entry in "pages" as an error; ' +
  '"ignore" leaves it out of the sync.';
const TAB_DESCRIPTION = 'Required when the document has more than one tab (the "tab=" value of the tab URL, e.g. t.0).';
const PATH_DESCRIPTION =
  'The final site path, e.g. /guides/getting-started. It must lie inside the URL prefix this source owns.';

/** One entry of "pages": a document (and tab) and its page. */
const PAGE_SCHEMA: ObjectSchema = {
  type: 'object',
  title: 'Page',
  properties: {
    documentId: {
      type: 'string',
      title: 'Document ID',
      description: 'The ID in the document URL (docs.google.com/document/d/<ID>/edit).',
      pattern: DRIVE_ID.source,
      minLength: 10,
      maxLength: 200,
    },
    tabId: {
      type: 'string',
      title: 'Tab ID',
      description: TAB_DESCRIPTION,
      pattern: TAB_ID.source,
      minLength: 1,
      maxLength: 128,
    },
    path: { type: 'string', title: 'Page path', description: PATH_DESCRIPTION, minLength: 1, maxLength: 200 },
    title: {
      type: 'string',
      title: 'Page title',
      description: 'Optional; defaults to the document name.',
      minLength: 1,
      maxLength: 300,
    },
    description: {
      type: 'string',
      title: 'Description',
      description: 'Optional meta description.',
      minLength: 1,
      maxLength: 500,
    },
    lang: {
      type: 'string',
      title: 'Language',
      description: 'Optional BCP 47 tag (ru, en-GB) when the page language differs from the site.',
      minLength: 2,
      maxLength: 35,
    },
  },
  required: ['documentId', 'path'],
};

export const configSchema: ObjectSchema = {
  type: 'object',
  title: 'Google Docs',
  properties: {
    auth: {
      type: 'string',
      title: 'Authentication',
      description: AUTH_DESCRIPTION,
      enum: ['service-account', 'oauth-refresh-token'],
    },
    folderId: {
      type: 'string',
      title: 'Drive folder ID',
      description: FOLDER_DESCRIPTION,
      pattern: DRIVE_ID.source,
      minLength: 10,
      maxLength: 200,
    },
    unmappedDocuments: {
      type: 'string',
      title: 'Documents without a page mapping',
      description: UNMAPPED_DESCRIPTION,
      enum: ['error', 'ignore'],
    },
    pages: {
      type: 'array',
      title: 'Pages',
      description: 'The reviewed document-to-page mapping: one entry per published page.',
      maxItems: MAX_PAGES,
      items: PAGE_SCHEMA,
    },
  },
  required: ['auth', 'pages'],
};
