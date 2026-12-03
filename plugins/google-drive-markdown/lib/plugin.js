// `google-drive-markdown` implementation: Foliwake Markdown files and their
// images from a Google Drive folder (and its subfolders), as authors keep them
// with Drive for desktop and a Markdown editor.
//
// SHARED CODE. Google authentication (service account / OAuth refresh token,
// read-only scope check, runtime-secret registration), the approved-fetch
// wrapper with Google's error and throttling mapping, and Drive v3 access
// (folder check, files.list pages, bounded alt=media downloads) come from the
// google-docs connector's exported modules (@foliwake/google-docs/auth, /http,
// /secrets, /drive). This file adds only the Markdown side, which follows
// git-markdown: native ID = front-matter `id` (or, with `identity: "file-id"`,
// the Drive file ID: no `id` needed, a written one is replaced by the page ID
// with a CONTENT_ID_IGNORED warning), document = the folder-relative
// path (layout preserved, so `images/…` references resolve), identity
// location map, image references read with the engine's own helpers.
//
// READ MODE observed-current: Drive has no folder-wide revision. One scan
// lists the whole folder tree once, one query per level (tree.js; md5Checksum,
// sha256Checksum and size of every file) and reads every Markdown file once,
// from the engine's item cache when the listing shows exactly the cached
// content (cache.js), else downloaded; readPage serves exactly those bytes,
// and readMedia downloads an image once per scan. Every download is checked
// against the md5Checksum (and sha256Checksum) it was listed with; a file
// still being saved is read again after a pause (settle.js). One that does
// not settle is that page's retryable SOURCE_CHANGED error ("still being
// saved"), never the whole scan's, and never newer bytes under an older
// revision; the engine keeps such a page's previous version (deferred).
// A Markdown file or image without an md5Checksum cannot be verified and is
// refused (fail closed), never returned under an unverified revision.
// The revision of an item is `md5:<md5Checksum>`, so an unchanged file keeps
// its revision across syncs; the engine's own byte digests decide what
// changed (`foliwake drafts --changed`). Each scan reads every Markdown file
// (the front-matter id is the native ID, by default); every listed item and media
// reference carries a content fingerprint (fingerprints.js), so the engine's
// incremental sync reads only changed pages and downloads only changed images.
//
// FLOW of a session (each step its own module; the shared state is the
// Session object built by createSession and passed to every step):
//   checkConnection  drive-api.js rootFolder → one files.list page
//   beginScan        discovery.js: an items scope of documents by file ID (readers/doc-scope.js), else
//                    drive-api.js rootFolder → tree.js listTree →
//                    read-markdown.js readMarkdown per file (cache.js, settle.js,
//                    incremental.js) → pages by native ID + fingerprints.js
//   listItems        discovery.js listedItems
//   readPage         read-page.js: the bytes discovery read, leaks.js check, images
//   readMedia        read-page.js: settle.js download, checked against the listing
//   readItem         readers/doc-item.js: ONE Google Docs document by file ID for an author's view (no
//                    scan, no listing: its parent chain up to the root folder), images deferred
//   openMedia        readers/doc-item.js: an image of such a view, by its short-lived handle
//   statItem         readers/doc-item.js: one files.get, for an author's status of a page (authors.locate)
// Every name, path and text shown goes through safe-text.js; the failure and
// warning texts are in errors.js; shared policy constants in policy.js.
import { CREDENTIALS, SCOPE_DRIVE_READONLY, createTokenProvider } from '@foliwake/google-docs/auth';
import { FOLDER_MIME, createDriveClient } from '@foliwake/google-docs/drive';
import { SourceFailure, checkOperation } from '@foliwake/google-docs/http';
import { createSecretRegistry } from '@foliwake/google-docs/secrets';

import { markdownCache } from './cache.js';
import { discover, listedItems } from './discovery.js';
import { rootFolder } from './drive-api.js';
import * as errors from './errors.js';
import { constituentSecrets } from './leaks.js';
import { DOWNLOADS_AT_ONCE, GOOGLE_DRIVE_MARKDOWN_ID, GOOGLE_DRIVE_MARKDOWN_NORMALIZATION } from './policy.js';
import { readMedia, readPage } from './read-page.js';
import { openDocMedia, readDocItem, statDocItem } from './readers/doc-item.js';
import { createSafeText } from './safe-text.js';
import { SETTLE } from './settle.js';
import { bindingOf, configSchema, readSettings, settingsProblems } from './settings.js';
import { CHILD_FIELDS } from './tree.js';

export { GOOGLE_DRIVE_MARKDOWN_ID, GOOGLE_DRIVE_MARKDOWN_NORMALIZATION };

/**
 * @typedef {import('foliwake/plugin-api').PluginDescriptor} PluginDescriptor
 * @typedef {import('foliwake/plugin-api').SourcePlugin} SourcePlugin
 * @typedef {import('foliwake/plugin-api').SourceSession} SourceSession
 * @typedef {import('foliwake/plugin-api').SessionContext} SessionContext
 * @typedef {import('foliwake/plugin-api').SourceDiagnostic} SourceDiagnostic
 * @typedef {import('./settings.js').DriveSettings} DriveSettings
 * @typedef {import('./discovery.js').Scan} Scan
 *
 * @typedef {object} Session  What every step of a session shares (built once by createSession).
 * @property {string} sourceId
 * @property {DriveSettings} settings
 * @property {ReturnType<typeof createDriveClient>} drive
 * @property {ReturnType<typeof markdownCache>} cache  the engine's item cache (null without one: every Markdown file is downloaded)
 * @property {import('./safe-text.js').SafeText} safe  every name, path and text shown (safe-text.js)
 * @property {boolean} byFileId  `identity: "file-id"`: the native ID is the Drive file ID; the front-matter `id` is not needed
 * @property {string} target  the folder as messages name it
 * @property {import('./settle.js').SettleTiming} settle  how a file still being saved is read again
 */

/** The one scope this connector requests: read-only file contents (alt=media needs more than drive.metadata.readonly). */
export const SCOPES = Object.freeze([SCOPE_DRIVE_READONLY]);

/** @type {PluginDescriptor} */
export const descriptor = {
  id: GOOGLE_DRIVE_MARKDOWN_ID,
  displayName: 'Google Drive folder (Markdown)',
  packageVersion: '0.1.0', // the registry records the version from package.json
  apiVersion: 1,
  normalizationVersion: GOOGLE_DRIVE_MARKDOWN_NORMALIZATION,
  configSchema,
  credentialSchema: [
    {
      name: CREDENTIALS.serviceAccountKey,
      label: 'Service-account JSON key',
      required: false,
      description: `auth "service-account": the whole JSON key file of a Google Cloud service account. Share the Drive folder with its e-mail address (Viewer). Requested scope: ${SCOPES.join(' ')}.`,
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
      description: `auth "oauth-refresh-token": a refresh token granted for ${SCOPES.join(' ')} (read-only). Broader grants are refused.`,
    },
  ],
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
  },
  help: {
    summary:
      'Reads Foliwake Markdown files and their images from a Google Drive folder and its subfolders (read-only), for example a folder authors edit with Drive for desktop. Folder structure is kept, so relative image references work.',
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
      'Foliwake Markdown files (*.md) with front matter (id, path, title) and component fences, in the folder and its subfolders',
      'Local raster images (jpg, jpeg, png, gif, webp, avif) referenced relative to the page, e.g. images/road.jpg',
      'Folders in My Drive and in shared drives; authentication with a service account or an OAuth refresh token (drive.readonly)',
      'With docs "read" (and identity file-id): Google Docs documents, one tab each, as the page file of their name (a document "ru" is "ru.md"); images inserted in a document are part of it',
    ],
    unsupported: [
      'Google Docs documents with docs "skip" (the default), Sheets and other Google-native files (skipped with a warning)',
      'A Google Docs document and a Markdown file with the same name in one folder (an error of both pages)',
      'Drive shortcuts (never followed; skipped with a warning, an image a page references through one is an error)',
      'Two files or folders with the same name in one folder (Drive allows it; the sync is refused until one is renamed)',
      'Files and folders whose names start with "." (not read, e.g. .obsidian; a hidden image a page needs is an error)',
      'Obsidian wiki links and embeds ([[page]], ![[image.png]]): use standard Markdown links and images',
      'Other file types (skipped with a warning) and writing to Drive (the connector is read-only)',
    ],
  },
};

/**
 * @param {DriveSettings} settings
 * @param {SessionContext} ctx
 * @param {import('./settle.js').SettleTiming} settle
 * @returns {SourceSession}
 */
function createSession(settings, ctx, settle) {
  const sourceId = ctx.sourceId;
  const runtimeSecrets = createSecretRegistry(ctx);
  const tokens = createTokenProvider(settings.auth, ctx.credentials, runtimeSecrets, SCOPES);
  const credentialSecrets = constituentSecrets(ctx.credentials);
  // The engine knows each credential value as a whole; the parts of a JSON key (its decoded
  // private key, PEM body lines, key ID) and their escaped forms are registered here, before any
  // discovery or log line, so the engine redacts them and refuses stored fields containing them.
  // Without registerSecret every operation fails with SOURCE_UNSUPPORTED before a token is used.
  if (typeof ctx.registerSecret === 'function') for (const value of credentialSecrets) runtimeSecrets.add(value);
  const prefix = settings.subfolder === '' ? '' : `${settings.subfolder}/`;
  const safe = createSafeText({ sourceId, prefix, credentialSecrets, runtimeSecrets });
  // The subfolder is part of the binding (a stored identity): one that carries credential material is refused outright.
  if (settings.subfolder !== '' && safe.leaks(settings.subfolder)) throw errors.subfolderSecret();
  const subfolder = settings.subfolder === '' ? '' : ` (subfolder ${safe.shownText(settings.subfolder)})`;
  /** @type {Session} */
  const session = {
    sourceId,
    settings,
    drive: createDriveClient(tokens),
    cache: markdownCache(ctx),
    safe,
    byFileId: settings.identity === 'file-id',
    target: `Google Drive folder ${settings.folderId}${subfolder}`,
    settle,
  };
  const { drive, target } = session;
  const binding = bindingOf(settings);
  /** @type {Map<string, Scan>} */
  const scans = new Map();
  let closed = false;
  const assertOpen = () => {
    if (closed) throw new Error('google-drive-markdown: the session is closed');
  };
  /** @param {string} scanId */
  const scanOf = (scanId) => {
    const scan = scans.get(scanId);
    if (!scan) throw errors.unknownScan();
    return scan;
  };

  return {
    async checkConnection(op) {
      assertOpen();
      try {
        const folder = await rootFolder(session, op);
        const page = await drive.listChildren(op, folder, null, { fields: CHILD_FIELDS, pageSize: 100 });
        const markdown = page.files.filter((f) => typeof f.name === 'string' && f.name.endsWith('.md')).length;
        safe.logTo(ctx.logger).info(`google-drive-markdown ${sourceId}: connection check passed (${target})`);
        /** @param {string} message */
        const empty = (message) =>
          safe.diagnostic({
            code: 'SOURCE_EMPTY_DISCOVERY',
            severity: 'warning',
            operation: 'checkConnection',
            message,
          });
        /** @type {SourceDiagnostic[]} */
        const diagnostics = page.files.length === 0 ? [empty(errors.folderEmpty(target))] : [];
        const folders = page.files.some((f) => f.mimeType === FOLDER_MIME);
        if (page.files.length > 0 && markdown === 0 && page.next === null && !folders) {
          diagnostics.push(empty(errors.folderWithoutMarkdown(target)));
        }
        return { ok: true, target, revision: null, binding, diagnostics };
      } catch (error) {
        if (!(error instanceof SourceFailure)) throw error;
        const { code, message, fix, retryable } = error;
        const failed = safe.diagnostic({ code, operation: 'checkConnection', message, fix, retryable });
        return { ok: false, target, revision: null, binding, diagnostics: [failed] };
      }
    },

    async beginScan(scope, op) {
      assertOpen();
      const { scanId, scan } = await discover(session, scope, op);
      scans.set(scanId, scan);
      const listed = scan.listedScope ? { listed: /** @type {const} */ ('scope') } : {};
      return { scanId, consistency: 'observed-current', revision: null, binding, ...listed };
    },

    async listItems(scanId, cursor, op) {
      assertOpen();
      const scan = scanOf(scanId);
      checkOperation(op);
      return listedItems(scan, cursor);
    },

    async readPage(request, op) {
      assertOpen();
      return readPage(session, scanOf(request.scanId), request, op);
    },

    async readMedia(request, op) {
      assertOpen();
      return readMedia(session, scanOf(request.scanId), request, op);
    },

    async readItem(request, op) {
      assertOpen();
      return readDocItem(session, request, op);
    },

    async openMedia(request, op) {
      assertOpen();
      return openDocMedia(session, request, op);
    },

    async statItem(request, op) {
      assertOpen();
      return statDocItem(session, request, op);
    },

    async close() {
      closed = true;
      scans.clear();
      tokens.invalidate();
    },
  };
}

/**
 * Builds the plugin (index.js).
 * @param {{ settle?: import('./settle.js').SettleTiming }} [options] how a file still being saved is read again
 *   (default SETTLE; tests shorten the pause)
 * @returns {SourcePlugin}
 */
export function buildPlugin({ settle = SETTLE } = {}) {
  return {
    descriptor,
    validateConfig(settings) {
      const problems = settingsProblems(settings);
      return problems.length === 0 ? { ok: true } : { ok: false, diagnostics: problems };
    },
    async create(settings, ctx) {
      const problems = settingsProblems(settings);
      if (problems.length > 0) throw errors.settingsInvalid(problems.map((p) => p.field).join(', '));
      return createSession(readSettings(settings), ctx, settle);
    },
  };
}
