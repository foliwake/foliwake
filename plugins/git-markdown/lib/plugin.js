// `git-markdown` implementation, written for the engine-owned draft Git
// acquisition API: Foliwake Markdown and its images from one branch
// of a GitHub or GitLab repository.
//
// TRANSPORT: none of its own. In create() — and only there — the plugin
// declares its repository with `ctx.requestRepository(...)` (authorization
// by REFERENCE to its `token` credential; the value is never passed). Every
// operation reads through `op.repository` (`resolve`, `pin`, `entries`,
// `read`): the engine resolves the branch to one commit per session,
// downloads and verifies the folder's tree, and serves bytes from its cache.
// The plugin starts no process, opens no connection, writes no file and
// never uses op.fetch. Without `requestRepository` or `op.repository` every
// operation fails closed with SOURCE_UNSUPPORTED. A RepositoryFailure's
// `code`, `retryable` and `retryAfterMs` are passed on unchanged.
//
// Read mode `immutable-revision`: discovery, every page and every image of a
// session come from the one pinned commit; every revision reported is it.
//
// Selection policy (connector policy, GAC-2 / GAQ-8): the engine downloads
// only `*.md` and the supported image types, and no hidden path — a path is
// hidden when ANY segment below the configured folder starts with '.'.
// Hidden Markdown files are not pages. An image a page needs that the policy
// excludes, that is missing, a symbolic link, behind a symbolic link, inside
// a submodule, a Git LFS pointer or too large is an explicit error tied to
// that page, never a silent omission.
//
// Identity: the native ID is the front-matter `id`; `document` is the path
// relative to the configured folder (byte-exact, as in the Git tree);
// locations are identity-mapped to the repository-relative path; the binding
// is the canonical repository address plus the folder.
import { randomBytes } from 'node:crypto';

import path from 'node:path';

import {
  artReferences,
  frontMatterId,
  imageReferences,
  isValidPageId,
  substituteFrontMatterId,
} from 'foliwake/plugin-helpers';

import { artHandle, isArtFolderPath, parseArtHandle } from './art-keys.js';

import { committedArtWarning, createDriveArt, driveClientFor, observedOf, shadowedMessage } from './drive-art.js';
import { SETTLE } from './drive-images.js';
import { itemFingerprint, mediaFingerprint } from './fingerprints.js';
import { MEDIA_TYPES, MEDIA_TYPES_FIX, mediaTypeOf } from './media-types.js';
import { bindingOf, canonicalRepository, readSettings, settingsProblems } from './settings.js';

/**
 * @typedef {import('foliwake/plugin-api').PluginDescriptor} PluginDescriptor
 * @typedef {import('foliwake/plugin-api').SourcePlugin} SourcePlugin
 * @typedef {import('foliwake/plugin-api').SourceSession} SourceSession
 * @typedef {import('foliwake/plugin-api').SessionContext} SessionContext
 * @typedef {import('foliwake/plugin-api').OperationContext} OperationContext
 * @typedef {import('foliwake/plugin-api').ConnectionResult} ConnectionResult
 * @typedef {import('foliwake/plugin-api').ScanHandle} ScanHandle
 * @typedef {import('foliwake/plugin-api').PageResult} PageResult
 * @typedef {import('foliwake/plugin-api').MediaResult} MediaResult
 * @typedef {import('foliwake/plugin-api').MediaReference} MediaReference
 * @typedef {import('foliwake/plugin-api').SourceDiagnostic} SourceDiagnostic
 * @typedef {import('foliwake/plugin-api').Origin} Origin
 * @typedef {import('foliwake/plugin-api').RepositoryAccess} RepositoryAccess
 * @typedef {import('foliwake/plugin-api').RepositoryEntry} RepositoryEntry
 * @typedef {import('foliwake/plugin-api').RepositoryPin} RepositoryPin
 * @typedef {import('./settings.js').GitSettings} GitSettings
 */

export const GIT_MARKDOWN_ID = 'git-markdown';
export const GIT_MARKDOWN_NORMALIZATION = 'git-markdown/1';
const BATCH = 200;
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const ART_FOLDER_SHOWN = '_art/, the folder of art keys';
const ART_FOLDER_FIX = 'Reference the picture by its art key, `art:<key>`.';
const MAX_PATH = 1000; // validator bound of document/origin paths
const LFS_POINTER = Buffer.from('version https://git-lfs.github.com/spec/');
const MODE_LINK = '120000';

/** What the engine downloads for this connector (GAC-1/GAC-2: a download filter, never a listing filter). */
export const INCLUDE = Object.freeze({ extensions: Object.freeze(['.md', ...Object.keys(MEDIA_TYPES)]), hidden: false });

const DRIVE_FOLDER_DESCRIPTION =
  'The Drive art folder (drive.google.com/drive/folders/<ID>), shared with the account (Viewer). Images whose ' +
  'path starts with the prefix are read from it by the rest of the path; every other image comes from the ' +
  'commit. A Drive-only change needs a sync (no Git push triggers one). Not part of the upstream binding.';
const ART_LIBRARY_DESCRIPTION =
  'Art keys (`art:<key>`): the shared manifest, a file at the root of the Drive art folder ' +
  '(default "art-library.json"). Every source that uses the same art folder shares it.';
const ART_MANIFEST_DESCRIPTION =
  'Art keys: this repository\'s manifest, a path below the pages folder (default "art-manifest.json"); ' +
  'its entries override the library per key and country.';
const SERVICE_ACCOUNT_DESCRIPTION =
  'driveImages.auth "service-account": the JSON key of a service account the Drive art folder is shared with ' +
  '(Viewer). Scope: drive.readonly.';

/** @type {PluginDescriptor} */
export const descriptor = {
  id: GIT_MARKDOWN_ID,
  displayName: 'Git repository (Markdown)',
  packageVersion: '0.2.0', // the registry records the version from package.json
  apiVersion: 1,
  normalizationVersion: GIT_MARKDOWN_NORMALIZATION,
  configSchema: {
    type: 'object',
    title: 'Git repository',
    properties: {
      repository: { type: 'string', title: 'Repository URL', description: 'https address of the content repository, e.g. https://github.com/acme/site-content or https://gitlab.com/acme/site-content. No user name, password or token in the address.', kind: 'url', pattern: '^https://', minLength: 9, maxLength: 2048 },
      branch: { type: 'string', title: 'Branch', description: 'Content branch to read, e.g. main. It is resolved to one commit per sync; it is independent of the frontend code branch.', minLength: 1, maxLength: 255, default: 'main' },
      subfolder: { type: 'string', title: 'Subfolder', description: 'Folder inside the repository that holds the pages (empty: the repository root).', maxLength: 1000 },
      username: { type: 'string', title: 'Token user name', description: 'Optional user name sent with the token for Git over HTTPS (ls-refs). Default: x-access-token (GitHub), oauth2 (GitLab). Only used when a token is set. Note: GitLab deploy tokens are NOT supported — the engine also reads the GitLab REST API, which does not accept deploy tokens; use a personal, project or group access token (read_api, read_repository).', minLength: 1, maxLength: 256 },
      provider: { type: 'string', title: 'Provider', description: 'auto (default): github.com is read as GitHub and gitlab.com as GitLab. Set "gitlab" for a self-managed GitLab on another host. Other hosts are not supported.', enum: ['auto', 'github', 'gitlab'] },
      // Text in Git, art in Drive (drive-images.js, drive-art.js).
      driveImages: {
        type: 'object',
        title: 'Images from a Google Drive folder',
        properties: {
          auth: {
            type: 'string',
            title: 'Google authentication',
            description: 'service-account (a JSON key in credentials.serviceAccountKey) or oauth-refresh-token.',
            enum: ['service-account', 'oauth-refresh-token'],
          },
          folderId: {
            type: 'string',
            title: 'Drive folder ID',
            description: DRIVE_FOLDER_DESCRIPTION,
            minLength: 10,
            maxLength: 200,
          },
          prefix: {
            type: 'string',
            title: 'Image path prefix',
            description: 'Folder path below the pages folder that maps to the Drive folder (default "art").',
            minLength: 1,
            maxLength: 200,
          },
          library: {
            type: 'string',
            title: 'Shared art library',
            description: ART_LIBRARY_DESCRIPTION,
            minLength: 6,
            maxLength: 200,
          },
          manifest: {
            type: 'string',
            title: 'Art manifest of this repository',
            description: ART_MANIFEST_DESCRIPTION,
            minLength: 6,
            maxLength: 200,
          },
        },
        required: ['auth', 'folderId'],
      },
    },
    required: ['repository', 'branch'],
  },
  credentialSchema: [
    // Google credentials of `driveImages`: the same names as google-drive-markdown (resolved by the engine).
    {
      name: 'serviceAccountKey',
      label: 'Service-account JSON key (Drive images)',
      required: false,
      description: SERVICE_ACCOUNT_DESCRIPTION,
    },
    {
      name: 'oauthClientId',
      label: 'OAuth client ID (Drive images)',
      required: false,
      description: 'driveImages.auth "oauth-refresh-token".',
    },
    {
      name: 'oauthClientSecret',
      label: 'OAuth client secret (Drive images)',
      required: false,
      description: 'driveImages.auth "oauth-refresh-token".',
    },
    {
      name: 'oauthRefreshToken',
      label: 'OAuth refresh token (Drive images)',
      required: false,
      description: 'driveImages.auth "oauth-refresh-token": a refresh token granted for drive.readonly.',
    },
    { name: 'token', label: 'Access token', required: false, description: 'Read-only access token for a private repository (GitHub: a fine-grained token with contents: read; GitLab: a personal, project or group access token with read_api and read_repository — deploy tokens are not supported). The site configuration names an environment variable; the engine sends the token only to the repository host. Leave unset for a public repository.' },
  ],
  capabilities: { readMode: 'immutable-revision', media: true, originKinds: ['file'], preservesLayout: true, dialects: ['blocks-v3'] },
  help: {
    summary: 'Reads Foliwake Markdown pages and their local images from one branch of a GitHub or GitLab repository, pinned to one commit per sync. The engine downloads and verifies the files; nothing is checked out, run or pushed.',
    links: [],
    supported: [
      'github.com and gitlab.com repositories (public, or private with a read-only token); self-managed GitLab with provider "gitlab"',
      'Foliwake Markdown files (*.md) with front matter (id, path, title) and component fences under the chosen folder',
      'Local raster images (jpg, jpeg, png, gif, webp, avif) referenced relative to the page and stored in the same commit',
      'With driveImages: images below the art prefix read from one Google Drive folder (read-only), verified against ' +
        "Drive's checksum and reused across syncs while unchanged",
    ],
    unsupported: [
      'Other Git hosts (including GitHub Enterprise Server), ssh://, git:// and other transports; addresses with embedded credentials',
      'GitLab deploy tokens (the engine also reads the GitLab REST API, which does not accept deploy tokens)',
      'Git LFS objects (pointer files are reported as errors)',
      'Submodules (never fetched; an unused one is a warning, an image a page references inside one is an error)',
      'Symbolic links (a linked Markdown file or image is an error; links are never followed)',
      'Files and folders whose names start with "." (not read; a hidden image a page needs is an error)',
      'Repository hooks, filters, builds or scripts (never executed)',
      'Writing to the repository (no push)',
      'With driveImages: Drive shortcuts, Google Docs/Drawings files as images, a sync started by a Drive change',
    ],
  },
};

/**
 * What the engine downloads for this source: with driveImages also `*.json` (the source's art manifest).
 * @param {GitSettings} settings
 */
const includedExtensions = (settings) => [...INCLUDE.extensions, ...(settings.driveImages ? ['.json'] : [])];

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * A failure reported by op.repository (RepositoryFailure): an Error with a
 * string `code` and a boolean `retryable`.
 * @param {unknown} error
 * @returns {error is Error & { code: string, retryable: boolean, retryAfterMs?: number | null }}
 */
const isRepositoryFailure = (error) => error instanceof Error && isRecord(error) && typeof error.code === 'string' && typeof error.retryable === 'boolean';

/** @param {unknown} error */
const retryAfterOf = (error) => (isRecord(error) && typeof error.retryAfterMs === 'number' && Number.isSafeInteger(error.retryAfterMs) && error.retryAfterMs >= 0 ? error.retryAfterMs : null);

/**
 * An Error the engine reads like a plugin exception (`code`, `retryable`, `retryAfterMs`).
 * @param {string} code
 * @param {string} message
 * @param {{ retryable?: boolean, retryAfterMs?: number | null }} [extra]
 */
function codedError(code, message, { retryable = false, retryAfterMs = null } = {}) {
  return Object.assign(new Error(message), { name: 'GitMarkdownError', code, retryable, retryAfterMs });
}

/** @param {Uint8Array} bytes */
const isLfsPointer = (bytes) => bytes.byteLength < 1024 && Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, LFS_POINTER.length)).equals(LFS_POINTER);

/** Hidden (connector policy, GAQ-8): ANY segment of the folder-relative path starts with '.'. @param {string} relative */
export const isHidden = (relative) => relative.split('/').some((segment) => segment.startsWith('.'));

/** A path the engine can materialize: non-empty posix segments, no '.'/'..', no backslash or control characters. @param {string} relative */
function safeRelativePath(relative) {
  if (relative === '' || relative.startsWith('/') || /[\\\u0000-\u001f\u007f]/.test(relative)) return false;
  return relative.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * Native ID of an item that can only be reported (no usable front-matter id):
 * `<kind>:<path>`, or a digest-free shortened form when the path is too long.
 * @param {string} kind
 * @param {string} relative
 * @param {number} index position in the tree (keeps long-path ids unique)
 */
const pseudoId = (kind, relative, index) => (relative.length <= MAX_PATH ? `${kind}:${relative}` : `${kind}:long-path-${index}`);

/**
 * Line (1-based) of the first occurrence of `needle` in `text`, or 1.
 * @param {string} text
 * @param {string} needle
 */
function lineOf(text, needle) {
  const at = text.indexOf(needle);
  if (at <= 0) return 1;
  let line = 1;
  for (let i = 0; i < at; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

/**
 * @typedef {object} PageItem
 * @property {string} nativeId
 * @property {string} path      Folder-relative path exactly as in the Git tree (the `document`).
 * @property {string} file      Repository-relative path (author-facing origin).
 * @property {null | { code: string, message: string, fix: string | null }} problem  Set for an item that can only be an error result.
 * @property {Uint8Array | null} bytes  The Markdown bytes, kept only with a Drive art folder (fingerprints.js).
 *
 * @typedef {object} Index  The session's pinned folder (one commit per session).
 * @property {RepositoryPin} pin
 * @property {Map<string, RepositoryEntry>} byPath  Every entry, byte-exact path → entry.
 * @property {string[]} submodules  Folder-relative gitlink paths.
 * @property {PageItem[]} pages  Every page candidate of the pinned folder, in Git tree order (never truncated:
 *   a scoped scan must be able to answer any requested native ID).
 *
 * @typedef {object} Scan
 * @property {Index} index
 * @property {PageItem[]} items  Listed items (one per native ID).
 * @property {Map<string, PageItem[]>} byNativeId
 * @property {Map<string, Map<string, Origin>>} handles  Media handle → (native ID → where the page references it).
 * @property {DriveImages | null} art  The Drive art folder of this scan, or null without `driveImages`.
 * @property {ArtKeys | null} keys  The art keys of this scan (`art:<key>`), or null without `driveImages`.
 *
 * @typedef {ReturnType<typeof import('./art-keys.js').createArtKeys>} ArtKeys
 *
 * @typedef {ReturnType<typeof import('./drive-images.js').createDriveImages>} DriveImages
 * @typedef {ReturnType<typeof createDriveArt>} DriveArt
 */

/**
 * @param {GitSettings} settings
 * @param {SessionContext} ctx
 * @param {boolean} requested  requestRepository was available and accepted the request in create()
 * @param {DriveArt | null} [driveArt]  the Drive art folder of `driveImages`, or null
 * @returns {SourceSession}
 */
function createSession(settings, ctx, requested, driveArt = null) {
  const sourceId = ctx.sourceId;
  const prefix = settings.subfolder === '' ? '' : `${settings.subfolder}/`;
  const target = `${canonicalRepository(settings.repository)} (branch ${settings.branch}${settings.subfolder === '' ? '' : `, folder ${settings.subfolder}`})`;
  const binding = bindingOf(settings);
  // The plugin never uses the token; its value only serves as a defensive
  // redaction of the plugin's own texts (the engine redacts again).
  const token = typeof ctx.credentials.token === 'string' && ctx.credentials.token.length >= 3 ? ctx.credentials.token : null;
  /** @param {string} text */
  const redact = (text) => (token === null ? text : text.split(token).join('[redacted]'));
  /** @param {string} relative */
  const repoPath = (relative) => `${prefix}${relative}`;

  /** @type {Map<string, Scan>} */
  const scans = new Map();
  /** @type {Promise<Index> | null} */
  let indexing = null;
  let closed = false;

  const assertOpen = () => {
    if (closed) throw new Error('git-markdown: the session is closed');
  };

  /**
   * @param {Pick<SourceDiagnostic, 'code' | 'operation' | 'message'> & Partial<SourceDiagnostic>} partial
   * @returns {SourceDiagnostic}
   */
  const diagnostic = (partial) => {
    const d = { severity: /** @type {'error'} */ ('error'), nativeId: null, origin: null, fix: null, retryable: false, source: sourceId, ...partial };
    return { ...d, message: redact(d.message), fix: d.fix === null ? null : redact(d.fix) };
  };

  /** @param {string} file @returns {Origin | null} */
  const fileOrigin = (file, line = 1) => (file.length <= MAX_PATH ? { kind: 'file', file, line, column: 1 } : null);

  /**
   * The engine's repository access of this operation, or the SOURCE_UNSUPPORTED reason there is none.
   * @param {OperationContext} op
   * @returns {RepositoryAccess | string}
   */
  function accessOf(op) {
    if (!requested) return 'this engine does not provide the Git acquisition (SessionContext.requestRepository); the plugin never connects to a repository itself';
    if (!op.repository) return 'the operation has no engine repository access (op.repository); the plugin never connects to a repository itself';
    return op.repository;
  }
  const UNSUPPORTED_FIX = 'Run this plugin on a Foliwake engine with the Git acquisition (requestRepository / op.repository).';

  /**
   * Cancellation and deadline before work starts.
   * @param {OperationContext} op
   * @returns {{ code: string, message: string, retryable: boolean } | null}
   */
  function precheck(op) {
    // Aligned with the engine acquisition: a cancellation is never retryable (never retried automatically after a user cancel).
    if (op.signal.aborted) return { code: 'SOURCE_CANCELLED', message: 'the operation was cancelled', retryable: false };
    if (Date.now() >= op.deadline) return { code: 'SOURCE_LIMIT_EXCEEDED', message: 'the operation deadline has passed', retryable: true };
    return null;
  }

  /**
   * Pins the session's commit (once) and indexes its folder: pages and their
   * native IDs, read from the engine's verified copy. Repository failures are
   * thrown unchanged.
   * @param {RepositoryAccess} repository
   * @param {OperationContext} op
   * @returns {Promise<Index>}
   */
  function indexOf(repository, op) {
    if (!indexing) {
      indexing = (async () => {
        const pin = await repository.pin();
        const entries = await repository.entries();
        /** @type {Map<string, RepositoryEntry>} */
        const byPath = new Map();
        /** @type {string[]} */
        const submodules = [];
        /** @type {PageItem[]} */
        const pages = [];
        /** @type {string[]} */
        const committedArt = [];
        let hiddenPages = 0;
        for (const [index, entry] of entries.entries()) {
          byPath.set(entry.path, entry);
          const reserved = entry.path.startsWith(`${driveArt?.prefix}/`) || isArtFolderPath(entry.path);
          if (driveArt && entry.type === 'blob' && reserved) {
            committedArt.push(entry.path);
          }
          if (entry.type === 'commit') {
            submodules.push(entry.path);
            continue;
          }
          if (entry.type !== 'blob' || !entry.path.endsWith('.md')) continue;
          if (isHidden(entry.path)) {
            hiddenPages += 1;
            continue;
          }
          const file = repoPath(entry.path);
          /** @param {string} kind @param {string} code @param {string} message @param {string | null} fix */
          const problem = (kind, code, message, fix) => {
            const nativeId = pseudoId(kind, entry.path, index);
            pages.push({ nativeId, path: entry.path, file, problem: { code, message, fix }, bytes: null });
          };
          if (entry.rawPathBase64 !== null || !safeRelativePath(entry.path)) {
            problem('file', 'SOURCE_UNSUPPORTED', `${JSON.stringify(file)}: the file name is not a safe path (not UTF-8, a backslash or control characters)`, 'Rename the file.');
            continue;
          }
          if (file.length > MAX_PATH) {
            problem('file', 'SOURCE_UNSUPPORTED', `a Markdown file path is longer than ${MAX_PATH} characters`, 'Use a shorter path.');
            continue;
          }
          if (entry.mode === MODE_LINK) {
            problem('link', 'SOURCE_UNSUPPORTED', `${file} is a symbolic link; links are not followed`, 'Replace the link with the file itself.');
            continue;
          }
          if (entry.lfsPointer === true) {
            problem('file', 'SOURCE_UNSUPPORTED', `${file} is a Git LFS pointer; LFS content is not supported`, 'Store the Markdown file directly in Git (not in LFS).');
            continue;
          }
          if (entry.size !== null && entry.size > op.limits.maxPageBytes) {
            problem('file', 'SOURCE_LIMIT_EXCEEDED', `${file} has ${entry.size} bytes (limit ${op.limits.maxPageBytes})`, null);
            continue;
          }
          /** @type {Uint8Array} */
          let bytes;
          try {
            bytes = await repository.read(entry.path, op.limits.maxPageBytes);
          } catch (error) {
            // A retryable failure (e.g. a corrupt stored object) fails the scan as it is; anything else is this file's problem.
            if (!isRepositoryFailure(error) || error.retryable) throw error;
            problem('file', error.code, `${file}: ${error.message}`, null);
            continue;
          }
          if (isLfsPointer(bytes)) {
            problem('file', 'SOURCE_UNSUPPORTED', `${file} is a Git LFS pointer; LFS content is not supported`, 'Store the Markdown file directly in Git (not in LFS).');
            continue;
          }
          const id = frontMatterId(bytes);
          const kept = driveArt ? bytes : null;
          if (isValidPageId(id)) pages.push({ nativeId: id, path: entry.path, file, problem: null, bytes: kept });
          // A file without a valid id still appears, so it is reported, never dropped.
          else problem('file', 'CONTENT_ID_INVALID', `${file} has no valid front-matter \`id\`; the id is the page's stable identity`, 'Add an `id:` line with lowercase letters, digits and hyphens.');
        }
        for (const submodule of submodules) op.logger.warn(redact(`git-markdown ${sourceId}: ${repoPath(submodule)} is a Git submodule; it is not read (an image inside it is an error)`));
        const ignoredArt = driveArt ? committedArtWarning(driveArt.prefix, committedArt, repoPath) : null;
        if (ignoredArt) op.logger.warn(redact(`git-markdown ${sourceId}: ${ignoredArt}`));
        op.logger.info(redact(`git-markdown ${sourceId}: ${target} pinned at ${pin.commit} (${pin.provider}, tree ${pin.treeOid}); ${pages.length} Markdown file(s), ${hiddenPages} hidden skipped, ${submodules.length} submodule(s)`));
        return { pin, byPath, submodules, pages };
      })();
      // A failed pin may be retried by a later scan of the session (the engine allows it).
      indexing.catch(() => {
        indexing = null;
      });
    }
    return indexing;
  }

  /** @param {string} scanId */
  const scanOf = (scanId) => {
    const scan = scans.get(scanId);
    if (!scan) throw codedError('SOURCE_INVALID_OUTPUT', 'git-markdown: unknown scan');
    return scan;
  };

  /**
   * Why an image reference cannot be read, or null when it names a readable
   * image of the pinned folder. Every check uses the pinned listing; nothing
   * is guessed from the file system.
   * @param {Index} index
   * @param {string} handle folder-relative image path
   * @param {OperationContext} op
   * @returns {{ code: string, message: string, fix: string | null } | null}
   */
  function imageProblem(index, handle, op) {
    const file = repoPath(handle);
    const segments = handle.split('/');
    // Parent folders: a submodule or a symbolic link on the way is never entered.
    for (let i = 1; i < segments.length; i += 1) {
      const parent = segments.slice(0, i).join('/');
      const entry = index.byPath.get(parent);
      if (entry?.type === 'commit') return { code: 'SOURCE_UNSUPPORTED', message: `${file} is inside the Git submodule ${repoPath(parent)}; submodules are not read`, fix: 'Move the image into this repository (outside the submodule).' };
      if (entry?.type === 'blob') {
        return entry.mode === MODE_LINK
          ? { code: 'CONTENT_IMAGE_NOT_FOUND', message: `${file} goes through the symbolic link ${repoPath(parent)}; links are not followed`, fix: 'Reference the image at its real location.' }
          : { code: 'CONTENT_IMAGE_NOT_FOUND', message: `${file} does not exist at commit ${index.pin.commit} (${repoPath(parent)} is a file)`, fix: 'Correct the image reference.' };
      }
    }
    const entry = index.byPath.get(handle);
    if (!entry) {
      const lower = handle.toLowerCase();
      const near = [...index.byPath.keys()].find((p) => p.toLowerCase() === lower);
      return { code: 'CONTENT_IMAGE_NOT_FOUND', message: `${file} does not exist at commit ${index.pin.commit} (names are case-sensitive)`, fix: near === undefined ? 'Add the image to the repository or correct the reference.' : `Did you mean ${repoPath(near)}? Names are case-sensitive.` };
    }
    if (entry.type === 'commit') return { code: 'SOURCE_UNSUPPORTED', message: `${file} is a Git submodule, not an image`, fix: 'Reference an image file of this repository.' };
    if (entry.type === 'tree') return { code: 'CONTENT_IMAGE_NOT_FOUND', message: `${file} is a folder, not an image`, fix: 'Correct the image reference.' };
    if (entry.mode === MODE_LINK) return { code: 'CONTENT_IMAGE_NOT_FOUND', message: `${file} is a symbolic link; links are not followed`, fix: 'Replace the link with the image file itself.' };
    if (isHidden(handle)) return { code: 'SOURCE_UNSUPPORTED', message: `${file} is excluded by the connector policy: a file or folder name starting with "." is not read`, fix: 'Move the image to a path without a name that starts with ".".' };
    if (entry.lfsPointer === true) return { code: 'SOURCE_UNSUPPORTED', message: `${file} is a Git LFS pointer; LFS content is not supported`, fix: 'Store the image directly in Git (not in LFS).' };
    if (entry.size !== null && entry.size > op.limits.maxMediaBytes) return { code: 'SOURCE_LIMIT_EXCEEDED', message: `${file} has ${entry.size} bytes (limit ${op.limits.maxMediaBytes})`, fix: 'Use a smaller image.' };
    return null;
  }

  /**
   * `{ fingerprint }` of a Drive image, so an unchanged image is reused from the base snapshot
   * without a download; {} for a Git image or one without a fingerprint (readMedia reports why).
   * @param {Scan} scan @param {string} handle @param {OperationContext} op
   */
  async function driveFingerprint(scan, handle, op) {
    if (!scan.art?.owns(handle)) return {};
    const found = await scan.art.resolve(op, handle);
    const fingerprint = found.ok ? mediaFingerprint(found.image) : null;
    return fingerprint === null ? {} : { fingerprint };
  }

  /**
   * Warnings of a page whose Drive images are also committed in Git (the Git files are ignored).
   * @param {Scan} scan @param {PageItem} item @param {readonly string[]} handles
   * @returns {SourceDiagnostic[]}
   */
  function shadowedWarnings(scan, item, handles) {
    const shadowed = handles.filter((h) => scan.art?.owns(h) && scan.index.byPath.has(h));
    return shadowed.map((handle) => diagnostic({
      code: 'CONTENT_IMAGE_IGNORED',
      severity: 'warning',
      operation: 'readPage',
      nativeId: item.nativeId,
      message: shadowedMessage(repoPath(handle)),
      fix: 'Remove the file from Git; the Drive art folder is the only source of these images.',
      origin: fileOrigin(item.file),
    }));
  }

  /**
   * The fingerprint of a listed item (only with a Drive art folder), or null.
   * @param {Scan} scan @param {PageItem} item @param {OperationContext} op
   */
  async function listedFingerprint(scan, item, op) {
    if (!scan.art || item.problem || item.bytes === null) return null;
    const sameId = scan.byNativeId.get(item.nativeId)?.length ?? 0;
    const input = { path: item.path, file: item.file, bytes: item.bytes, sameId };
    return itemFingerprint(input, { byPath: scan.index.byPath, art: scan.art, keys: scan.keys, op });
  }

  /**
   * readMedia of a Drive image: below the Drive prefix (`art`), or an art key variant (`keys`). The revision is
   * null: a Drive file is not part of the pinned commit; the snapshot pins the bytes and `observed` names the file.
   * @param {{ art?: DriveImages, keys?: ArtKeys }} from
   * @param {{ scanId: string, nativeId: string, handle: string }} request
   * @param {OperationContext} op
   * @returns {Promise<MediaResult>}
   */
  async function readDriveMedia(from, request, op) {
    const scan = scanOf(request.scanId);
    const file = repoPath(request.handle);
    const users = scan.handles.get(request.handle);
    const origin = users?.get(request.nativeId) ?? fileOrigin(file);
    const { nativeId } = request;
    /**
     * @type {(code: string, message: string, fix?: string | null, retryable?: boolean,
     *   retryAfterMs?: number | null) => MediaResult}
     */
    const fail = (code, message, fix = null, retryable = false, retryAfterMs = null) => ({
      kind: 'error',
      diagnostic: diagnostic({ code, operation: 'readMedia', nativeId, message, retryable, fix, origin }),
      retryable,
      retryAfterMs,
    });
    const pre = precheck(op);
    if (pre) return fail(pre.code, pre.message, null, pre.retryable);
    if (!users) return fail('SOURCE_INVALID_OUTPUT', 'unknown media handle');
    const target = from.keys ? await artTargetOf(from.keys, request.handle, op) : null;
    const mediaType = mediaTypeOf(target?.file ?? request.handle);
    if (!mediaType) return fail('CONTENT_IMAGE_TYPE', `${file} is not a supported image type`, MEDIA_TYPES_FIX);
    const read = await readExternal(from, target, request.handle, op);
    if (!read.ok) {
      const { code, message, fix, retryable, retryAfterMs } = read.problem;
      return fail(code, message, fix, retryable, retryAfterMs);
    }
    return { kind: 'ready', bytes: read.bytes, mediaType, revision: null };
  }

  /**
   * The variant and key of an art handle, with the file its variant resolved to, or null.
   * @param {ArtKeys} keys @param {string} handle @param {OperationContext} op
   */
  async function artTargetOf(keys, handle, op) {
    const parsed = parseArtHandle(handle);
    if (!parsed) return null;
    const resolved = await keys.resolve(op, parsed.key);
    const variant = resolved.ok ? resolved.variants.find((v) => v.variant === parsed.variant) : undefined;
    return variant ? { ...parsed, file: variant.file } : null;
  }

  /**
   * The bytes of a Drive image: an art key variant, or a path below the Drive prefix.
   * @param {{ art?: DriveImages, keys?: ArtKeys }} from
   * @param {{ variant: string, key: string } | null} target
   * @param {string} handle
   * @param {OperationContext} op
   */
  function readExternal(from, target, handle, op) {
    const { maxMediaBytes } = op.limits;
    if (from.keys && target) return from.keys.read(op, target.variant, target.key, maxMediaBytes);
    if (from.art) return from.art.read(op, handle, maxMediaBytes);
    const unknown = { code: 'SOURCE_INVALID_OUTPUT', message: 'unknown media handle', fix: null };
    const problem = { ...unknown, retryable: false, retryAfterMs: null };
    return Promise.resolve({ ok: /** @type {const} */ (false), problem });
  }

  /**
   * The source's own art manifest (`driveImages.manifest`) from the pinned commit: its bytes, null when the commit
   * has none, or the repository's failure.
   * @param {Index} index @param {OperationContext} op
   */
  async function ownManifest(index, op) {
    const entry = driveArt ? index.byPath.get(driveArt.manifest) : undefined;
    if (!entry) return { bytes: null };
    const repository = accessOf(op);
    const problemOf = (/** @type {string} */ code, /** @type {string} */ message, retryable = false) => ({
      ok: /** @type {const} */ (false),
      problem: { code, message, fix: null, retryable, retryAfterMs: null },
    });
    if (typeof repository === 'string') return problemOf('SOURCE_UNSUPPORTED', repository);
    try {
      return { bytes: await repository.read(entry.path, MAX_MANIFEST_BYTES) };
    } catch (error) {
      if (!isRepositoryFailure(error)) throw error;
      return problemOf(error.code, `${repoPath(entry.path)}: ${error.message}`, error.retryable);
    }
  }

  /**
   * The media of the art keys a page uses: every variant of every key, at `_art/<variant>/<key>.<ext>`
   * relative to the page; or the page error of the first key that cannot be used, at its line.
   * @param {Scan} scan @param {PageItem} item @param {Uint8Array} bytes @param {string} text
   * @param {string | null} authoringDefault @param {OperationContext} op
   * @returns {Promise<{ media: MediaReference[] } | { error: PageResult }>}
   */
  async function artMediaOf(scan, item, bytes, text, authoringDefault, op) {
    /** @type {MediaReference[]} */
    const media = [];
    if (!scan.keys) return { media };
    const from = path.posix.dirname(item.path);
    for (const ref of artReferences(bytes, { authoringDefault })) {
      const origin = fileOrigin(item.file, lineOf(text, ref.reference));
      const resolved = await scan.keys.resolve(op, ref.key);
      if (!resolved.ok) return { error: artPageError(item, resolved.problem, origin) };
      for (const variant of resolved.variants) {
        const handle = artHandle(variant.variant, ref.key);
        const users = scan.handles.get(handle) ?? new Map();
        if (origin) users.set(item.nativeId, origin);
        scan.handles.set(handle, users);
        const fingerprint = mediaFingerprint(variant.image);
        const name = path.posix.relative(from, variant.file);
        media.push({ name, handle, origin, ...(fingerprint === null ? {} : { fingerprint }) });
      }
    }
    return { media };
  }

  /**
   * The page error of an art key that cannot be used.
   * @param {PageItem} item @param {import('./drive-images.js').Problem} problem @param {Origin | null} origin
   * @returns {PageResult}
   */
  function artPageError(item, problem, origin) {
    const { code, message, fix, retryable, retryAfterMs } = problem;
    const { nativeId } = item;
    const d = diagnostic({ code, operation: 'readPage', nativeId, message, fix, retryable, origin });
    return { kind: 'error', nativeId, diagnostic: d, retryable, retryAfterMs };
  }

  /**
   * The Drive art folder of a new scan, checked once per scan (it must exist, be shared and be a
   * folder); a failure rejects the scan with the Drive code.
   * @param {OperationContext} op
   */
  async function driveImagesOf(op) {
    if (!driveArt) return null;
    try {
      return await driveArt.beginScan(op);
    } catch (error) {
      if (!isRepositoryFailure(error)) throw error;
      const message = `git-markdown ${sourceId}: Drive art folder: ${redact(error.message)}`;
      throw codedError(error.code, message, { retryable: error.retryable, retryAfterMs: retryAfterOf(error) });
    }
  }

  /**
   * The Drive art folder's problem in checkConnection, as a diagnostic, or null.
   * @param {OperationContext} op
   */
  async function driveConnectionProblem(op) {
    const found = driveArt ? await driveArt.check(op) : null;
    if (!found) return null;
    op.logger.warn(redact(`git-markdown ${sourceId}: the Drive art folder check failed (${found.code})`));
    return diagnostic({ ...found, operation: 'checkConnection' });
  }

  return {
    async checkConnection(op) {
      assertOpen();
      /** @param {SourceDiagnostic} d @returns {ConnectionResult} */
      const fail = (d) => ({ ok: false, target, revision: null, binding, diagnostics: [d] });
      const pre = precheck(op);
      if (pre) return fail(diagnostic({ ...pre, operation: 'checkConnection' }));
      const repository = accessOf(op);
      if (typeof repository === 'string') return fail(diagnostic({ code: 'SOURCE_UNSUPPORTED', operation: 'checkConnection', message: repository, fix: UNSUPPORTED_FIX }));
      try {
        const { commit } = await repository.resolve();
        op.logger.info(redact(`git-markdown ${sourceId}: ${target} is readable at ${commit}`));
        const drive = await driveConnectionProblem(op);
        if (drive) return { ok: false, target, revision: commit, binding, diagnostics: [drive] };
        return { ok: true, target, revision: commit, binding, diagnostics: [] };
      } catch (error) {
        if (!isRepositoryFailure(error)) throw error;
        op.logger.warn(redact(`git-markdown ${sourceId}: connection check failed (${error.code})`));
        return fail(diagnostic({ code: error.code, operation: 'checkConnection', message: error.message, retryable: error.retryable }));
      }
    },

    async beginScan(scope, op) {
      assertOpen();
      const pre = precheck(op);
      if (pre) throw codedError(pre.code, pre.message, { retryable: pre.retryable });
      const repository = accessOf(op);
      if (typeof repository === 'string') throw codedError('SOURCE_UNSUPPORTED', repository);
      // RepositoryFailures (code, retryable, retryAfterMs) propagate unchanged.
      const index = await indexOf(repository, op);
      const wanted = scope.kind === 'items' ? new Set(scope.nativeIds) : null;
      /** @type {Map<string, PageItem[]>} */
      const byNativeId = new Map();
      for (const page of index.pages) if (!wanted || wanted.has(page.nativeId)) byNativeId.set(page.nativeId, [...(byNativeId.get(page.nativeId) ?? []), page]);
      // Each native ID is listed once; two files with one id are a readPage error (CONTENT_ID_DUPLICATE).
      const all = [...byNativeId.values()].map((list) => list[0]).filter((item) => item !== undefined);
      // The index is complete, so a scoped scan answers every requested id (never a false "missing").
      // An unscoped listing stops at one more than the item budget: enough for the engine to see it
      // exceeded (SOURCE_LIMIT_EXCEEDED), never a silently truncated "complete" discovery.
      const items = wanted === null && all.length > op.limits.maxItems ? all.slice(0, op.limits.maxItems + 1) : all;
      const scanId = `gm_${randomBytes(8).toString('hex')}`;
      const art = await driveImagesOf(op);
      const keys = art && driveArt ? driveArt.keysOf(art, (o) => ownManifest(index, o)) : null;
      scans.set(scanId, { index, items, byNativeId, handles: new Map(), art, keys });
      return { scanId, consistency: 'immutable-revision', revision: index.pin.commit, binding };
    },

    async listItems(scanId, cursor, op) {
      assertOpen();
      const scan = scanOf(scanId);
      if (op.signal.aborted) throw codedError('SOURCE_CANCELLED', 'the operation was cancelled', { retryable: false });
      const start = cursor === null ? 0 : /^\d{1,9}$/.test(cursor) ? Number(cursor) : -1;
      if (start < 0 || start > scan.items.length) throw codedError('SOURCE_INVALID_OUTPUT', 'invalid listItems cursor');
      const slice = scan.items.slice(start, start + BATCH);
      const end = start + slice.length;
      const complete = end >= scan.items.length;
      // The document path (ItemDescriptor.path) only for a native ID that names one file (two stay CONTENT_ID_DUPLICATE).
      /** @param {PageItem} item */
      const one = (item) => scan.byNativeId.get(item.nativeId)?.length === 1 && item.path.length <= MAX_PATH;
      /** @param {PageItem} item */
      const listed = (item) => ({
        nativeId: item.nativeId,
        revision: scan.index.pin.commit,
        title: item.path.slice(0, 500),
        ...(one(item) ? { path: item.path } : {}),
      });
      const items = [];
      for (const item of slice) {
        const fingerprint = scan.art ? { fingerprint: await listedFingerprint(scan, item, op) } : {};
        items.push({ ...listed(item), ...fingerprint });
      }
      return { items, next: complete ? null : String(end), complete };
    },

    async readPage(request, op) {
      assertOpen();
      const scan = scanOf(request.scanId);
      const revision = scan.index.pin.commit;
      /** @type {(code: string, message: string, file: string | null, fix?: string | null, retryable?: boolean, retryAfterMs?: number | null) => PageResult} */
      const fail = (code, message, file, fix = null, retryable = false, retryAfterMs = null) => ({
        kind: 'error',
        nativeId: request.nativeId,
        diagnostic: diagnostic({ code, operation: 'readPage', nativeId: request.nativeId, message, fix, retryable, origin: file === null ? null : fileOrigin(file) }),
        retryable,
        retryAfterMs,
      });
      const pre = precheck(op);
      if (pre) return fail(pre.code, pre.message, null, null, pre.retryable);
      // No silent fallback: this session can only answer for its pinned commit.
      if (request.expectedRevision !== null && request.expectedRevision !== revision) {
        return fail('SOURCE_CHANGED', `the requested revision ${request.expectedRevision} is not the commit this sync is pinned to (${revision})`, null, 'Sync again.');
      }
      const list = scan.byNativeId.get(request.nativeId) ?? [];
      const [item] = list;
      if (!item) {
        return { kind: 'missing', nativeId: request.nativeId, diagnostic: diagnostic({ code: 'SOURCE_ITEM_MISSING', severity: 'warning', operation: 'readPage', nativeId: request.nativeId, message: `no Markdown file with that id exists at commit ${revision}` }) };
      }
      if (list.length > 1) return fail('CONTENT_ID_DUPLICATE', `page id ${JSON.stringify(request.nativeId)} is used by ${list.map((e) => e.file).join(', ')}`, item.file, 'Give each page a unique `id`.');
      if (item.problem) return fail(item.problem.code, item.problem.message, item.file, item.problem.fix);
      const repository = accessOf(op);
      if (typeof repository === 'string') return fail('SOURCE_UNSUPPORTED', repository, item.file, UNSUPPORTED_FIX);
      /** @type {Uint8Array} */
      let bytes;
      try {
        bytes = await repository.read(item.path, op.limits.maxPageBytes);
      } catch (error) {
        if (!isRepositoryFailure(error)) throw error;
        return fail(error.code, `${item.file}: ${error.message}`, item.file, null, error.retryable, retryAfterOf(error));
      }
      // The blob is content-addressed and pinned; its identity cannot have changed.
      if (frontMatterId(bytes) !== request.nativeId) return fail('SOURCE_INVALID_OUTPUT', `${item.file} does not carry the id it was listed with`, item.file);
      /** @type {Uint8Array} */
      let markdown;
      try {
        markdown = request.pageId === request.nativeId ? bytes : substituteFrontMatterId(bytes, request.pageId);
      } catch (error) {
        return fail('CONTENT_ID_INVALID', `${item.file}: the front-matter id cannot be mapped to page id ${request.pageId} (${error instanceof Error ? error.message : 'error'})`, item.file);
      }
      const text = new TextDecoder('utf-8').decode(bytes);
      /** @type {MediaReference[]} */
      const media = [];
      for (const ref of imageReferences(bytes, item.path, { authoringDefault: request.authoringDefault ?? null })) {
        if (ref.reference.length > MAX_PATH || repoPath(ref.path).length > MAX_PATH) return fail('SOURCE_UNSUPPORTED', `${item.file} references an image path longer than ${MAX_PATH} characters`, item.file, 'Use a shorter image path.');
        const origin = fileOrigin(item.file, lineOf(text, ref.reference));
        // Every local image reference is offered; readMedia reports one that cannot be read, tied to this page and line.
        if (scan.keys && isArtFolderPath(ref.path)) {
          const message = `${item.file}: ${ref.reference} is in ${ART_FOLDER_SHOWN}`;
          return fail('SOURCE_UNSUPPORTED', message, item.file, ART_FOLDER_FIX);
        }
        const users = scan.handles.get(ref.path) ?? new Map();
        if (origin) users.set(request.nativeId, origin);
        scan.handles.set(ref.path, users);
        media.push({ name: ref.reference, handle: ref.path, origin, ...(await driveFingerprint(scan, ref.path, op)) });
      }
      const keyed = await artMediaOf(scan, item, bytes, text, request.authoringDefault ?? null, op);
      if ('error' in keyed) return keyed.error;
      media.push(...keyed.media);
      const handles = media.map((m) => m.handle);
      const observed = scan.art ? await observedOf(scan.art, op, handles, scan.keys) : undefined;
      return {
        kind: 'ready',
        nativeId: request.nativeId,
        pageId: request.pageId,
        revision,
        normalizationVersion: GIT_MARKDOWN_NORMALIZATION,
        fetchedAt: new Date().toISOString(),
        document: item.path,
        markdown,
        locations: { kind: 'identity', file: item.file },
        media,
        diagnostics: scan.art ? shadowedWarnings(scan, item, handles) : [],
        ...(observed === undefined ? {} : { observed }),
      };
    },

    async readMedia(request, op) {
      assertOpen();
      const scan = scanOf(request.scanId);
      if (scan.art?.owns(request.handle)) return readDriveMedia({ art: scan.art }, request, op);
      if (scan.keys && parseArtHandle(request.handle)) return readDriveMedia({ keys: scan.keys }, request, op);
      const file = repoPath(request.handle);
      const users = scan.handles.get(request.handle);
      // The page's reference (file and line) when known, else the image path.
      const origin = users?.get(request.nativeId) ?? fileOrigin(file);
      /** @type {(code: string, message: string, fix?: string | null, retryable?: boolean, retryAfterMs?: number | null) => MediaResult} */
      const fail = (code, message, fix = null, retryable = false, retryAfterMs = null) => ({
        kind: 'error',
        diagnostic: diagnostic({ code, operation: 'readMedia', nativeId: request.nativeId, message, retryable, fix, origin }),
        retryable,
        retryAfterMs,
      });
      const pre = precheck(op);
      if (pre) return fail(pre.code, pre.message, null, pre.retryable);
      // Handles are opaque to the engine; only ones this scan issued are read.
      if (!users) return fail('SOURCE_INVALID_OUTPUT', 'unknown media handle');
      const mediaType = mediaTypeOf(request.handle);
      if (!mediaType) return fail('CONTENT_IMAGE_TYPE', `${file} is not a supported image type`, MEDIA_TYPES_FIX);
      const problem = imageProblem(scan.index, request.handle, op);
      if (problem) return fail(problem.code, problem.message, problem.fix);
      const repository = accessOf(op);
      if (typeof repository === 'string') return fail('SOURCE_UNSUPPORTED', repository, UNSUPPORTED_FIX);
      /** @type {Uint8Array} */
      let bytes;
      try {
        bytes = await repository.read(request.handle, op.limits.maxMediaBytes);
      } catch (error) {
        if (!isRepositoryFailure(error)) throw error;
        return fail(error.code, `${file}: ${error.message}`, null, error.retryable, retryAfterOf(error));
      }
      if (isLfsPointer(bytes)) return fail('SOURCE_UNSUPPORTED', `${file} is a Git LFS pointer; LFS content is not supported`, 'Store the image directly in Git (not in LFS).');
      return { kind: 'ready', bytes, mediaType, revision: scan.index.pin.commit };
    },

    async close() {
      closed = true;
      scans.clear();
      indexing = null;
    },
  };
}

/**
 * Builds the plugin (index.js). `settle`: how an image still being saved to the Drive art folder is
 * downloaded again (attempts and pause; default 3 downloads, 4 s apart) — a test seam, the
 * registry passes nothing.
 * @param {{ settle?: import('./drive-images.js').SettleTiming }} [options]
 * @returns {SourcePlugin}
 */
export function buildPlugin({ settle = SETTLE } = {}) {
  return {
    descriptor,
    validateConfig(settings) {
      const problems = settingsProblems(isRecord(settings) ? settings : {});
      return problems.length === 0 ? { ok: true } : { ok: false, diagnostics: problems };
    },
    async create(settings, ctx) {
      const problems = settingsProblems(settings);
      if (problems.length > 0) throw codedError('SOURCE_CONFIG_INVALID', `git-markdown: invalid settings (${problems.map((p) => p.field).join(', ')})`);
      const typed = readSettings(settings);
      // The repository is declared here, during create(), and only here.
      // Authorization is by REFERENCE to the declared `token` field; the value
      // is never passed. Without requestRepository the session is created but
      // every operation fails with SOURCE_UNSUPPORTED. An engine refusal
      // (SOURCE_CONFIG_INVALID / SOURCE_UNSUPPORTED) is thrown from create().
      let requested = false;
      if (typeof ctx.requestRepository === 'function') {
        const hasToken = typeof ctx.credentials.token === 'string' && ctx.credentials.token !== '';
        ctx.requestRepository({
          kind: 'git',
          repository: typed.repository,
          ref: { kind: 'branch', name: typed.branch },
          subfolder: typed.subfolder,
          auth: hasToken ? { credential: 'token', ...(typed.username === null ? {} : { username: typed.username }) } : null,
          provider: typed.provider,
          // With driveImages the source's art manifest (`*.json`) is read from the commit too.
          include: { extensions: includedExtensions(typed), hidden: INCLUDE.hidden },
        });
        requested = true;
        if (!hasToken && typed.username !== null) ctx.logger.warn(`git-markdown ${ctx.sourceId}: "username" is set but no token is configured; the repository is read anonymously`);
      }
      const config = typed.driveImages;
      const driveArt = config ? createDriveArt(config, await driveClientFor(config, ctx), settle) : null;
      return createSession(typed, ctx, requested, driveArt);
    },
  };
}
