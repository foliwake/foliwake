// The engine's check of a plugin's RepositoryRequest (design §1.2; GAC-1,
// GAC-2, GAC-5, GAQ-6). The same checker serves the coordinator and
// createTestRepository (foliwake/plugin-testing).
//
// The request is checked and deep-copied, then frozen: mutating the
// plugin's object afterwards has no effect. Failures are AcquisitionErrors:
// SOURCE_CONFIG_INVALID (malformed request, unknown credential, empty
// credential value) or SOURCE_UNSUPPORTED (a host/provider this version does
// not support). Provider rules: github.com is only ever `github` and
// gitlab.com only `gitlab`; another host needs an explicit `gitlab`
// (self-managed); `github` on another host (GitHub Enterprise Server) and
// every other forge are SOURCE_UNSUPPORTED — never a fallback to running
// git. Because a provider is tied to its host, changing `provider` can never
// keep the repository address and so cannot bypass the binding check.
import { fail } from './errors.js';

export interface CheckedRepositoryRequest {
  readonly kind: 'git';
  readonly provider: 'github' | 'gitlab';
  /** Canonical https URL without `.git` (lower-case host). */
  readonly repository: string;
  readonly host: string;
  /** Port as written ('' = 443). */
  readonly port: string;
  /** Repository path: `owner/repo` (GitHub), `namespace/…/project` (GitLab). */
  readonly path: string;
  readonly branch: string;
  readonly subfolder: string;
  readonly auth: { readonly credential: string; readonly username: string | null } | null;
  readonly include: { readonly extensions: readonly string[] | null; readonly hidden: boolean; readonly paths?: readonly string[] };
}

const bad = (message: string): Error => fail('SOURCE_CONFIG_INVALID', `requestRepository: ${message}`, { retryable: false });
const unsupported = (message: string): Error => fail('SOURCE_UNSUPPORTED', `requestRepository: ${message}`, { retryable: false });
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const CONTROL = /[\u0000-\u001f\u007f]/;

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw bad(`unknown field ${JSON.stringify(key)} in ${where}`);
}

/** Git branch name rules (the subset of git check-ref-format that matters here). */
export function isSafeBranch(name: unknown): name is string {
  if (typeof name !== 'string' || name.length === 0 || Buffer.byteLength(name) > 255) return false;
  if (CONTROL.test(name) || /[ ~^:?*[\\]/.test(name)) return false;
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return false;
  if (name.includes('..') || name.includes('//') || name.includes('@{') || name === '@') return false;
  return name.split('/').every((seg) => seg !== '' && !seg.startsWith('.'));
}

/** A repository-relative folder: '' or posix segments without '.', '..' or empty ones. */
export function isSafeSubfolder(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value === '') return true;
  if (Buffer.byteLength(value) > 1000 || CONTROL.test(value) || value.includes('\\')) return false;
  return value.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

export function checkRepositoryRequest(value: unknown, ctx: { credentialNames: readonly string[]; credentials: Readonly<Record<string, string>>; httpsPorts: readonly number[] }): CheckedRepositoryRequest {
  if (!isRecord(value)) throw bad('the request must be an object');
  onlyKeys(value, ['kind', 'repository', 'ref', 'subfolder', 'auth', 'provider', 'include'], 'the request');
  if (value.kind !== 'git') throw bad('kind must be "git"');

  // repository
  if (typeof value.repository !== 'string') throw bad('repository must be an https URL');
  let url: URL;
  try {
    url = new URL(value.repository);
  } catch {
    throw bad('repository must be an https URL');
  }
  if (url.protocol !== 'https:') throw bad('repository must use https (no http, ssh, file or git transport)');
  if (url.username || url.password) throw bad('repository must not contain credentials (use auth.credential)');
  if (url.search || url.hash || value.repository.includes('?') || value.repository.includes('#')) throw bad('repository must not have a query or fragment');
  if (url.port && !ctx.httpsPorts.includes(Number(url.port))) throw bad(`port ${url.port} is neither 443 nor one of the source's operator httpsPorts`);
  let repoPath: string;
  try {
    repoPath = decodeURIComponent(url.pathname);
  } catch {
    throw bad('repository has an invalid path');
  }
  repoPath = repoPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '');
  const segments = repoPath.split('/');
  // Forge namespace and project names: letters, digits, '.', '_', '-' (no '?', '#', '%', spaces…), so the
  // address the binding names is exactly the one every request reaches.
  if (!repoPath || segments.some((s) => s === '.' || s === '..' || !/^[A-Za-z0-9._-]+$/.test(s))) throw bad('repository has an invalid path (letters, digits, ".", "_" and "-" per segment)');
  const host = url.hostname.toLowerCase().replace(/\.$/, '');

  // provider (GAQ-6)
  const requested = value.provider ?? 'auto';
  if (requested !== 'auto' && requested !== 'github' && requested !== 'gitlab') throw bad('provider must be "auto", "github" or "gitlab"');
  let provider: 'github' | 'gitlab';
  if (host === 'github.com') {
    if (requested === 'gitlab') throw unsupported('github.com is served by the GitHub provider only');
    provider = 'github';
  } else if (host === 'gitlab.com') {
    if (requested === 'github') throw unsupported('gitlab.com is served by the GitLab provider only');
    provider = 'gitlab';
  } else if (requested === 'gitlab') provider = 'gitlab';
  else if (requested === 'github') throw unsupported(`GitHub Enterprise Server (${host}) is not supported; supported: github.com, gitlab.com, self-managed GitLab with provider "gitlab"`);
  else throw unsupported(`${host} is not a supported Git host; supported: github.com, gitlab.com, and self-managed GitLab with provider "gitlab"`);
  if (provider === 'github' && segments.length !== 2) throw bad('a GitHub repository is https://github.com/<owner>/<repository>');
  if (provider === 'gitlab' && segments.length < 2) throw bad('a GitLab repository is https://<host>/<namespace>/<project>');

  // ref
  if (!isRecord(value.ref)) throw bad('ref must be { kind: "branch", name }');
  onlyKeys(value.ref, ['kind', 'name'], 'ref');
  if (value.ref.kind !== 'branch') throw bad('ref.kind must be "branch" (v1)');
  if (!isSafeBranch(value.ref.name)) throw bad('ref.name is not a valid branch name');

  // subfolder
  if (!isSafeSubfolder(value.subfolder)) throw bad('subfolder must be a relative posix path without ".", ".." or empty segments (\'\' for the root)');

  // auth (by reference only)
  let auth: CheckedRepositoryRequest['auth'] = null;
  if (value.auth !== undefined && value.auth !== null) {
    if (!isRecord(value.auth)) throw bad('auth must be { credential, username? } or null');
    onlyKeys(value.auth, ['credential', 'username'], 'auth');
    const credential = value.auth.credential;
    if (typeof credential !== 'string' || !ctx.credentialNames.includes(credential)) throw bad('auth.credential must name a credential field this plugin declares');
    const token = ctx.credentials[credential];
    if (typeof token !== 'string' || token.length === 0) throw bad(`the credential "${credential}" has no value; set it before syncing (nothing was sent)`);
    if (/[\r\n\0]/.test(token)) throw bad(`the credential "${credential}" contains a line break or NUL; it cannot be sent as a header`);
    const username = value.auth.username;
    if (username !== undefined && (typeof username !== 'string' || username.length === 0 || username.length > 256 || CONTROL.test(username) || username.includes(':'))) throw bad('auth.username must be a non-empty name without ":"');
    auth = Object.freeze({ credential, username: typeof username === 'string' ? username : null });
  }

  const include = includeOf(value.include);

  const port = url.port;
  return Object.freeze({
    kind: 'git' as const,
    provider,
    repository: `https://${host}${port ? `:${port}` : ''}/${segments.join('/')}`,
    host,
    port,
    path: segments.join('/'),
    branch: value.ref.name,
    subfolder: value.subfolder,
    auth,
    include,
  });
}

/** include (GAC-1/GAC-2: a download filter): extensions, hidden paths, and exact paths. */
function includeOf(value: unknown): CheckedRepositoryRequest['include'] {
  let extensions: string[] | null = null;
  let hidden = true;
  let paths: string[] = [];
  if (value !== undefined) {
    if (!isRecord(value)) throw bad('include must be { extensions?, hidden?, paths? }');
    onlyKeys(value, ['extensions', 'hidden', 'paths'], 'include');
    if (value.paths !== undefined) paths = includedPaths(value.paths);
    if (value.extensions !== undefined) {
      const list = value.extensions;
      if (!Array.isArray(list) || list.length > 64 || !list.every((e) => typeof e === 'string' && /^\.[a-z0-9]{1,16}$/.test(e))) throw bad('include.extensions must be at most 64 lower-case suffixes like ".md"');
      extensions = [...new Set(list as string[])].sort();
    }
    if (value.hidden !== undefined) {
      if (typeof value.hidden !== 'boolean') throw bad('include.hidden must be a boolean');
      hidden = value.hidden;
    }
  }
  return Object.freeze({
    extensions: extensions ? Object.freeze(extensions) : null,
    hidden,
    ...(paths.length > 0 ? { paths: Object.freeze(paths) } : {}),
  });
}

/** include.paths: at most 128 exact folder-relative file paths (the table files of a site's collections). */
function includedPaths(list: unknown): string[] {
  const valid = (p: unknown) => typeof p === 'string' && p !== '' && isSafeSubfolder(p) && Buffer.byteLength(p) <= 1000;
  if (!Array.isArray(list) || list.length > 128 || !list.every(valid)) {
    throw bad('include.paths must be at most 128 folder-relative file paths without ".", ".." or empty segments');
  }
  return [...new Set(list as string[])].sort();
}

/** Same request (after checking): a repeated identical requestRepository() is ignored. */
export function sameRequest(a: CheckedRepositoryRequest, b: CheckedRepositoryRequest): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The Git acquisition hidden rule as the include filter applies it (connector policy,
 * GAQ-8): a path is hidden when ANY segment of its folder-relative path
 * starts with '.'; the configured folder itself is not tested.
 */
export const isHiddenPath = (folderRelative: string): boolean => folderRelative.split('/').some((s) => s.startsWith('.'));

/** Suffix match on the last segment, ASCII case-insensitive. */
export function selectedBy(include: CheckedRepositoryRequest['include'], folderRelative: string): boolean {
  if (!include.hidden && isHiddenPath(folderRelative)) return false;
  if (include.paths?.includes(folderRelative)) return true;
  if (include.extensions === null) return true;
  const name = folderRelative.slice(folderRelative.lastIndexOf('/') + 1).replace(/[A-Z]/g, (c) => c.toLowerCase());
  return include.extensions.some((e) => name.endsWith(e) && name.length > e.length - 1);
}
