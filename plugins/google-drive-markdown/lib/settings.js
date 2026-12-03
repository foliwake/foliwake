// Settings of the google-drive-markdown plugin: the declarative schema, pure
// validation, normalization and the upstream binding. No I/O, no network, no
// secrets (credentials are environment-variable references the engine
// resolves; their names are the google-docs connector's, so one Google
// service account or OAuth client serves both connectors).
import { DRIVE_ID } from '@foliwake/google-docs/drive';

/**
 * @typedef {import('foliwake/plugin-api').ObjectSchema} ObjectSchema
 * @typedef {import('foliwake/plugin-api').FieldDiagnostic} FieldDiagnostic
 * @typedef {'front-matter' | 'file-id'} DriveIdentity
 * @typedef {'skip' | 'read'} DocsMode
 * @typedef {{ auth: 'service-account' | 'oauth-refresh-token', folderId: string, subfolder: string,
 *   identity: DriveIdentity, docs: DocsMode }} DriveSettings
 */

const KNOWN = new Set(['auth', 'folderId', 'subfolder', 'identity', 'docs']);
/** How a Markdown file is identified (the native ID): its front-matter `id` (default) or its Drive file ID. */
export const IDENTITIES = Object.freeze(/** @type {const} */ (['front-matter', 'file-id']));
/** What the folder does with Google Docs documents: skip them with a warning (default) or read them as pages. */
export const DOCS_MODES = Object.freeze(/** @type {const} */ (['skip', 'read']));
const CONTROL = /[\u0000-\u001f\u007f]/;

/** @type {ObjectSchema} */
export const configSchema = {
  type: 'object',
  title: 'Google Drive folder (Markdown)',
  properties: {
    auth: {
      type: 'string',
      title: 'Authentication',
      description:
        'service-account: a JSON key of a service account the folder is shared with (Viewer). oauth-refresh-token: an OAuth client plus a refresh token a user granted for drive.readonly.',
      enum: ['service-account', 'oauth-refresh-token'],
    },
    folderId: {
      type: 'string',
      title: 'Drive folder ID',
      description:
        'The ID in the folder URL (drive.google.com/drive/folders/<ID>). The folder and all its subfolders are read.',
      pattern: DRIVE_ID.source,
      minLength: 10,
      maxLength: 200,
    },
    subfolder: {
      type: 'string',
      title: 'Subfolder',
      description:
        'Optional folder path inside the Drive folder that holds the pages, e.g. lessons or site/ru (empty: the folder itself).',
      maxLength: 1000,
    },
    identity: {
      type: 'string',
      title: 'Page identity',
      description:
        'front-matter (default): each file names its page with an `id:` line. file-id: the Drive file is the page — no `id:` needed; renaming or moving the file keeps the page (new path, same page); a file deleted and uploaded again is a new page. Choose it when the source is created: changing it later blocks sync (another upstream binding).',
      enum: [...IDENTITIES],
    },
    docs: {
      type: 'string',
      title: 'Google Docs documents',
      description:
        'skip (default): Google Docs documents in the folder are skipped with a warning. read: each document is a page, ' +
        'read like a Markdown file of the same name (a document "ru" is the page file "ru.md"); needs identity file-id. ' +
        'A document and a Markdown file with the same name in one folder are an error of both pages. ' +
        'Not part of the binding: it can be changed on an existing source.',
      enum: [...DOCS_MODES],
    },
  },
  required: ['auth', 'folderId'],
};

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** @param {string} subfolder */
export const normalizeSubfolder = (subfolder) => subfolder.replace(/^\/+/, '').replace(/\/+$/, '');

/**
 * '' or a relative posix folder path: no '.', '..' or empty segments, no
 * backslash or control characters. Leading/trailing '/' are accepted and removed.
 * @param {unknown} value
 */
export function isSafeSubfolder(value) {
  if (typeof value !== 'string') return false;
  const s = normalizeSubfolder(value);
  if (s === '') return true;
  if (Buffer.byteLength(s) > 1000 || CONTROL.test(s) || s.includes('\\')) return false;
  return s.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * Field diagnostics for `settings` (empty = valid). Pure.
 * @param {Readonly<Record<string, unknown>>} settings
 * @returns {FieldDiagnostic[]}
 */
export function settingsProblems(settings) {
  /** @type {FieldDiagnostic[]} */
  const out = [];
  const fail = (/** @type {string} */ field, /** @type {string} */ message) =>
    out.push({ field, code: 'SOURCE_CONFIG_INVALID', message });
  if (!isRecord(settings)) {
    return [{ field: 'settings', code: 'SOURCE_CONFIG_INVALID', message: '"settings" must be an object' }];
  }
  for (const key of Object.keys(settings)) if (!KNOWN.has(key)) fail(key, `unknown setting "${key}"`);
  if (settings.auth !== 'service-account' && settings.auth !== 'oauth-refresh-token') {
    fail('auth', '"auth" must be service-account or oauth-refresh-token');
  }
  if (typeof settings.folderId !== 'string' || !DRIVE_ID.test(settings.folderId)) {
    fail('folderId', '"folderId" must be a Google Drive folder ID (the <ID> of drive.google.com/drive/folders/<ID>)');
  }
  if (settings.identity !== undefined && settings.identity !== 'front-matter' && settings.identity !== 'file-id') {
    fail('identity', '"identity" must be front-matter or file-id');
  }
  out.push(...docsProblems(settings));
  if (settings.subfolder !== undefined && !isSafeSubfolder(settings.subfolder)) {
    fail(
      'subfolder',
      '"subfolder" must be a folder path inside the Drive folder (relative, no "." or ".." segments, no backslash; empty for the folder itself)',
    );
  }
  return out;
}

/**
 * Problems of the `docs` setting: a known mode, and `read` only with file-ID identity (a document has no
 * front matter to carry an `id:` line).
 * @param {Readonly<Record<string, unknown>>} settings
 * @returns {FieldDiagnostic[]}
 */
function docsProblems(settings) {
  const fail = (/** @type {string} */ message) => [{ field: 'docs', code: 'SOURCE_CONFIG_INVALID', message }];
  if (settings.docs === undefined || settings.docs === 'skip') return [];
  if (settings.docs !== 'read') return fail('"docs" must be skip or read');
  if (settings.identity !== 'file-id')
    return fail('"docs": "read" needs "identity": "file-id" (documents have no `id:` line)');
  return [];
}

/**
 * The validated settings as a typed record. Call only after settingsProblems() returned [].
 * @param {Readonly<Record<string, unknown>>} settings
 * @returns {DriveSettings}
 */
export function readSettings(settings) {
  return {
    auth: settings.auth === 'oauth-refresh-token' ? 'oauth-refresh-token' : 'service-account',
    folderId: String(settings.folderId),
    subfolder: normalizeSubfolder(typeof settings.subfolder === 'string' ? settings.subfolder : ''),
    identity: settings.identity === 'file-id' ? 'file-id' : 'front-matter',
    docs: settings.docs === 'read' ? 'read' : 'skip',
  };
}

/**
 * The stable, secret-free upstream identity: the Drive folder ID plus the
 * chosen subfolder. Folder IDs never change when a folder is renamed or
 * moved, so the binding survives both; a different folder is a different
 * binding (SOURCE_BINDING_CHANGED). The file-ID identity is part of it,
 * as another scheme (`google-drive-files:`, never a suffix a subfolder name
 * could also produce): its native IDs mean other things than front-matter
 * IDs, so switching an existing source either way blocks sync and page-ID
 * reuse instead of rebinding every page. The default keeps its binding.
 * @param {DriveSettings} settings
 */
export function bindingOf(settings) {
  const scheme = settings.identity === 'file-id' ? 'google-drive-files' : 'google-drive-folder';
  return `${scheme}:${settings.folderId}${settings.subfolder === '' ? '' : `#${settings.subfolder}`}`;
}
