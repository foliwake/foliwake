// The repository address of a git-markdown source: its parts, the provider the engine will use for its
// host, the canonical credential-free form and the upstream binding. Pure; the rules mirror the engine's
// own request check (requestRepository), which checks again and alone decides network policy.

/** The `provider` setting. */
export type Provider = 'auto' | 'github' | 'gitlab';

export type ParsedRepository =
  { ok: true; host: string; port: string; segments: string[] } | { ok: false; message: string };

export type ProviderChoice = { ok: true; provider: 'github' | 'gitlab' } | { ok: false; message: string };

export const CONTROL = /[\u0000-\u001f\u007f]/;

const NO_SPACES = '"repository" must not contain spaces or control characters';
const HTTPS_ONLY =
  '"repository" must be an https:// URL (ssh, git://, http, file and other transports are not supported)';
const NO_USER_INFO =
  '"repository" must not contain a user name, password or token; set the "token" credential reference instead';
const NO_QUERY = '"repository" must not contain a query string or fragment';
const NO_PERCENT = '"repository" must not contain percent-encoded characters';
const PATH_RULE =
  '"repository" must name a repository path (letters, digits, ".", "_" and "-" per segment), ' +
  'e.g. https://github.com/acme/site-content';

const refused = (message: string): ParsedRepository => ({ ok: false, message });

/** Why the URL itself (before its path) is refused, or null. */
function urlProblem(repository: string, url: URL): string | null {
  if (url.protocol !== 'https:') return HTTPS_ONLY;
  if (url.username !== '' || url.password !== '') return NO_USER_INFO;
  if (url.search !== '' || url.hash !== '' || repository.includes('?') || repository.includes('#')) return NO_QUERY;
  if (url.hostname === '') return '"repository" must name a host';
  if (repository.includes('%')) return NO_PERCENT;
  return null;
}

/** The repository URL parts, or a reason it is refused. */
export function parseRepository(repository: string): ParsedRepository {
  if (CONTROL.test(repository) || /\s/.test(repository)) return refused(NO_SPACES);
  let url: URL;
  try {
    url = new URL(repository);
  } catch {
    return refused('"repository" is not a valid URL');
  }
  const problem = urlProblem(repository, url);
  if (problem !== null) return refused(problem);
  const path = url.pathname
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
  const segments = path.split('/');
  const badSegment = segments.some((s) => s === '.' || s === '..' || !/^[A-Za-z0-9._-]+$/.test(s));
  if (path === '' || badSegment) return refused(PATH_RULE);
  return { ok: true, host: url.hostname.toLowerCase().replace(/\.$/, ''), port: url.port, segments };
}

/** The provider the engine will use for `host`, or why the combination is not supported. */
export function providerFor(host: string, requested: Provider): ProviderChoice {
  if (host === 'github.com') {
    if (requested !== 'gitlab') return { ok: true, provider: 'github' };
    return { ok: false, message: 'github.com is read with the GitHub provider; set "provider" to "auto" or "github"' };
  }
  if (host === 'gitlab.com') {
    if (requested !== 'github') return { ok: true, provider: 'gitlab' };
    return { ok: false, message: 'gitlab.com is read with the GitLab provider; set "provider" to "auto" or "gitlab"' };
  }
  if (requested === 'gitlab') return { ok: true, provider: 'gitlab' };
  if (requested === 'github') {
    const message =
      `GitHub Enterprise Server (${host}) is not supported; ` +
      'supported are github.com, gitlab.com and self-managed GitLab ("provider": "gitlab")';
    return { ok: false, message };
  }
  const message =
    `${host} is not a supported Git host for "provider": "auto"; ` +
    'supported are github.com, gitlab.com and, with "provider": "gitlab", a self-managed GitLab';
  return { ok: false, message };
}

/**
 * Credential-free canonical repository address, the same form the engine
 * keys its acquisition on: `https://<lower-case host>[:port]/<path>` without
 * a trailing slash or one `.git` suffix. The path keeps its case.
 * @param repository a repository that passed settingsProblems()
 */
export function canonicalRepository(repository: string): string {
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
 */
export function bindingOf(settings: { repository: string; subfolder: string }): string {
  const base = canonicalRepository(settings.repository);
  return settings.subfolder === '' ? base : `${base}#${settings.subfolder}`;
}
