// Settings of the git-markdown plugin: pure validation, normalization and the
// upstream binding. No I/O, no network, no secrets (credentials are not
// settings: a source names environment variables for the `token` and Google
// credentials, and the engine resolves them).
//
// The rules mirror the engine's own request check (the draft Git
// acquisition API, requestRepository) so validateConfig refuses what the engine would refuse,
// with a field diagnostic, before any sync starts. The engine checks again;
// it alone decides network policy (public addresses, operator httpsPorts).

/**
 * @typedef {import('foliwake/plugin-api').FieldDiagnostic} FieldDiagnostic
 * @typedef {'auto' | 'github' | 'gitlab'} Provider
 * @typedef {'service-account' | 'oauth-refresh-token'} GoogleAuth
 * @typedef {{ auth: GoogleAuth, folderId: string, prefix: string, library: string,
 *   manifest: string }} DriveImagesSettings
 * @typedef {{ repository: string, branch: string, subfolder: string, provider: Provider, username: string | null,
 *   driveImages: DriveImagesSettings | null }} GitSettings
 */

export const PROVIDERS = /** @type {const} */ (['auto', 'github', 'gitlab']);
const KNOWN = new Set(['repository', 'branch', 'subfolder', 'provider', 'username', 'driveImages']);
// `driveImages`: images below `prefix` are read from one Google Drive folder (drive-images.js).
const DRIVE_IMAGES_KNOWN = new Set(['auth', 'folderId', 'prefix', 'library', 'manifest']);
export const DEFAULT_ART_LIBRARY = 'art-library.json';
export const DEFAULT_ART_MANIFEST = 'art-manifest.json';
const LIBRARY_MESSAGE = '"driveImages.library" must be a file name ending in .json (no "/", not hidden)';
const MANIFEST_MESSAGE =
  '"driveImages.manifest" must be a path below the pages folder ending in .json (no hidden segments)';
const DRIVE_FOLDER_ID = /^[A-Za-z0-9_-]{10,200}$/;
const DRIVE_FOLDER_MESSAGE = '"driveImages.folderId" must be a Drive folder ID (drive.google.com/drive/folders/<ID>)';
const DRIVE_PREFIX_MESSAGE =
  '"driveImages.prefix" must be a folder path below the pages folder, e.g. "art" (no hidden segments)';
export const DEFAULT_DRIVE_IMAGES_PREFIX = 'art';
const CONTROL = /[\u0000-\u001f\u007f]/;

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * A git branch name (the subset of git check-ref-format the engine applies).
 * @param {unknown} name
 * @returns {name is string}
 */
export function isSafeBranch(name) {
  if (typeof name !== 'string' || name.length === 0 || Buffer.byteLength(name) > 255) return false;
  if (CONTROL.test(name) || /[ ~^:?*[\\]/.test(name)) return false;
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return false;
  if (name.includes('..') || name.includes('//') || name.includes('@{') || name === '@') return false;
  return name.split('/').every((segment) => segment !== '' && !segment.startsWith('.'));
}

/** @param {string} subfolder */
export const normalizeSubfolder = (subfolder) => (subfolder.endsWith('/') ? subfolder.slice(0, -1) : subfolder);

/**
 * '' (the repository root) or a relative posix folder without '.', '..' or
 * empty segments, backslashes or control characters (one trailing '/' is
 * accepted and removed). The configured folder itself may start with '.':
 * the hidden-path rule applies only below it (Git acquisition contract).
 * @param {unknown} value
 */
export function isSafeSubfolder(value) {
  if (typeof value !== 'string') return false;
  if (value === '') return true;
  const s = normalizeSubfolder(value);
  if (s === '' || Buffer.byteLength(s) > 1000 || CONTROL.test(s) || s.includes('\\') || s.startsWith('/')) return false;
  return s.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * The repository URL parts, or a reason it is refused.
 * @param {string} repository
 * @returns {{ ok: true, host: string, port: string, segments: string[] } | { ok: false, message: string }}
 */
function parseRepository(repository) {
  if (CONTROL.test(repository) || /\s/.test(repository)) return { ok: false, message: '"repository" must not contain spaces or control characters' };
  /** @type {URL} */
  let url;
  try {
    url = new URL(repository);
  } catch {
    return { ok: false, message: '"repository" is not a valid URL' };
  }
  if (url.protocol !== 'https:') return { ok: false, message: '"repository" must be an https:// URL (ssh, git://, http, file and other transports are not supported)' };
  if (url.username !== '' || url.password !== '') return { ok: false, message: '"repository" must not contain a user name, password or token; set the "token" credential reference instead' };
  if (url.search !== '' || url.hash !== '' || repository.includes('?') || repository.includes('#')) return { ok: false, message: '"repository" must not contain a query string or fragment' };
  if (url.hostname === '') return { ok: false, message: '"repository" must name a host' };
  if (repository.includes('%')) return { ok: false, message: '"repository" must not contain percent-encoded characters' };
  const path = url.pathname.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '');
  const segments = path.split('/');
  if (path === '' || segments.some((s) => s === '.' || s === '..' || !/^[A-Za-z0-9._-]+$/.test(s))) {
    return { ok: false, message: '"repository" must name a repository path (letters, digits, ".", "_" and "-" per segment), e.g. https://github.com/acme/site-content' };
  }
  return { ok: true, host: url.hostname.toLowerCase().replace(/\.$/, ''), port: url.port, segments };
}

/**
 * The provider the engine will use for `host`, or why the combination is not supported.
 * @param {string} host
 * @param {Provider} requested
 * @returns {{ ok: true, provider: 'github' | 'gitlab' } | { ok: false, message: string }}
 */
export function providerFor(host, requested) {
  if (host === 'github.com') return requested === 'gitlab' ? { ok: false, message: 'github.com is read with the GitHub provider; set "provider" to "auto" or "github"' } : { ok: true, provider: 'github' };
  if (host === 'gitlab.com') return requested === 'github' ? { ok: false, message: 'gitlab.com is read with the GitLab provider; set "provider" to "auto" or "gitlab"' } : { ok: true, provider: 'gitlab' };
  if (requested === 'gitlab') return { ok: true, provider: 'gitlab' };
  if (requested === 'github') return { ok: false, message: `GitHub Enterprise Server (${host}) is not supported; supported are github.com, gitlab.com and self-managed GitLab ("provider": "gitlab")` };
  return { ok: false, message: `${host} is not a supported Git host for "provider": "auto"; supported are github.com, gitlab.com and, with "provider": "gitlab", a self-managed GitLab` };
}

/**
 * Field diagnostics for `settings` (empty = valid). Pure.
 * @param {Readonly<Record<string, unknown>>} settings
 * @returns {FieldDiagnostic[]}
 */
export function settingsProblems(settings) {
  /** @type {FieldDiagnostic[]} */
  const out = [];
  const fail = (/** @type {string} */ field, /** @type {string} */ message) => out.push({ field, code: 'SOURCE_CONFIG_INVALID', message });
  if (!isRecord(settings)) return [{ field: 'settings', code: 'SOURCE_CONFIG_INVALID', message: '"settings" must be an object' }];
  for (const key of Object.keys(settings)) if (!KNOWN.has(key)) fail(key, `unknown setting "${key}"`);
  const { repository, branch, subfolder, provider, username } = settings;

  const requested = provider === undefined ? 'auto' : provider;
  const providerOk = typeof requested === 'string' && /** @type {readonly string[]} */ (PROVIDERS).includes(requested);
  if (!providerOk) fail('provider', '"provider" must be "auto", "github" or "gitlab"');

  if (typeof repository !== 'string' || repository === '') fail('repository', '"repository" must be the https URL of the Git repository');
  else {
    const parsed = parseRepository(repository);
    if (!parsed.ok) fail('repository', parsed.message);
    else if (providerOk) {
      const chosen = providerFor(parsed.host, /** @type {Provider} */ (requested));
      if (!chosen.ok) fail('provider', chosen.message);
      else if (chosen.provider === 'github' && parsed.segments.length !== 2) fail('repository', 'a GitHub repository is https://github.com/<owner>/<repository>');
      else if (chosen.provider === 'gitlab' && parsed.segments.length < 2) fail('repository', 'a GitLab repository is https://<host>/<namespace>/<project>');
    }
  }
  if (!isSafeBranch(branch)) fail('branch', '"branch" must be a valid Git branch name (e.g. "main")');
  if (username !== undefined && (typeof username !== 'string' || username.length === 0 || username.length > 256 || CONTROL.test(username) || /[\s:]/.test(username))) fail('username', '"username" must be a non-empty user name without spaces or ":" (at most 256 characters)');
  if (subfolder !== undefined && !isSafeSubfolder(subfolder)) fail('subfolder', '"subfolder" must be a folder inside the repository (relative, no "." or ".." segments, no backslash; empty for the root)');
  if (settings.driveImages !== undefined) driveImagesProblems(settings.driveImages, fail);
  return out;
}

/**
 * A prefix of the Drive art folder: a folder path below the pages folder, without hidden segments.
 * @param {unknown} prefix
 */
function isSafePrefix(prefix) {
  if (typeof prefix !== 'string' || prefix === '' || !isSafeSubfolder(prefix)) return false;
  return !normalizeSubfolder(prefix).split('/').some((segment) => segment.startsWith('.'));
}

/**
 * Problems of the `driveImages` setting (the Drive art folder, drive-images.js), through `fail`.
 * @param {unknown} value
 * @param {(field: string, message: string) => void} fail
 */
function driveImagesProblems(value, fail) {
  if (!isRecord(value)) {
    fail('driveImages', '"driveImages" must be an object with "auth" and "folderId"');
    return;
  }
  for (const key of Object.keys(value)) {
    if (!DRIVE_IMAGES_KNOWN.has(key)) fail(`driveImages.${key}`, `unknown setting "driveImages.${key}"`);
  }
  if (value.auth !== 'service-account' && value.auth !== 'oauth-refresh-token') {
    fail('driveImages.auth', '"driveImages.auth" must be service-account or oauth-refresh-token');
  }
  if (typeof value.folderId !== 'string' || !DRIVE_FOLDER_ID.test(value.folderId)) {
    fail('driveImages.folderId', DRIVE_FOLDER_MESSAGE);
  }
  if (value.prefix !== undefined && !isSafePrefix(value.prefix)) fail('driveImages.prefix', DRIVE_PREFIX_MESSAGE);
  if (value.library !== undefined && !isJsonName(value.library, false)) fail('driveImages.library', LIBRARY_MESSAGE);
  if (value.manifest !== undefined && !isJsonName(value.manifest, true)) fail('driveImages.manifest', MANIFEST_MESSAGE);
}

/**
 * A manifest name: a `.json` file name (or, with `nested`, a path below the pages folder), nothing hidden.
 * @param {unknown} value
 * @param {boolean} nested
 */
function isJsonName(value, nested) {
  if (typeof value !== 'string' || !value.endsWith('.json') || value.length > 200) return false;
  if (!nested && value.includes('/')) return false;
  return isSafePrefix(value);
}

/**
 * The validated settings as a typed record. Call only after settingsProblems() returned [].
 * @param {Readonly<Record<string, unknown>>} settings
 * @returns {GitSettings}
 */
export function readSettings(settings) {
  return {
    repository: String(settings.repository),
    branch: String(settings.branch),
    subfolder: normalizeSubfolder(typeof settings.subfolder === 'string' ? settings.subfolder : ''),
    provider: /** @type {Provider} */ (typeof settings.provider === 'string' ? settings.provider : 'auto'),
    username: typeof settings.username === 'string' ? settings.username : null,
    driveImages: readDriveImages(settings.driveImages),
  };
}

/** @param {unknown} value @returns {DriveImagesSettings | null} */
function readDriveImages(value) {
  if (!isRecord(value)) return null;
  return {
    auth: value.auth === 'oauth-refresh-token' ? 'oauth-refresh-token' : 'service-account',
    folderId: String(value.folderId),
    prefix: typeof value.prefix === 'string' ? normalizeSubfolder(value.prefix) : DEFAULT_DRIVE_IMAGES_PREFIX,
    library: typeof value.library === 'string' ? value.library : DEFAULT_ART_LIBRARY,
    manifest: typeof value.manifest === 'string' ? value.manifest : DEFAULT_ART_MANIFEST,
  };
}

/**
 * Credential-free canonical repository address, the same form the engine
 * keys its acquisition on: `https://<lower-case host>[:port]/<path>` without
 * a trailing slash or one `.git` suffix. The path keeps its case.
 * @param {string} repository a repository that passed settingsProblems()
 */
export function canonicalRepository(repository) {
  const parsed = parseRepository(repository);
  if (!parsed.ok) throw new TypeError(parsed.message);
  return `https://${parsed.host}${parsed.port ? `:${parsed.port}` : ''}/${parsed.segments.join('/')}`;
}

/**
 * The stable, secret-free upstream identity. Host names are lower-cased
 * (DNS is case-insensitive); the repository PATH keeps its case exactly as
 * configured: a case-only edit of the path is
 * a different binding (SOURCE_BINDING_CHANGED), never silently folded.: the canonical repository
 * address plus the chosen subfolder. The branch and commit are revisions and
 * the provider follows from the host, so neither is part of it.
 * The Drive art folder (`driveImages`) is not part of it either (decision 2026-11-29): the binding
 * guards what native IDs mean, and they come from the commit only. Another art folder changes the
 * configuration digest instead, so the next sync reads every page and downloads every image.
 * @param {GitSettings} settings
 */
export function bindingOf(settings) {
  const base = canonicalRepository(settings.repository);
  return settings.subfolder === '' ? base : `${base}#${settings.subfolder}`;
}
