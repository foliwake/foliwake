// Repository binding: code for a site is prepared only from
// its configured checkout. When a repository URL is configured, the checkout's
// `origin` must name the same repository (equivalent SSH/HTTPS forms and an
// optional .git suffix are accepted). Local-only sites bind to the canonical
// checkout path instead. Offline: no fetch, push or API call. This catches
// configuration mistakes; it does not prove repository authenticity.
import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';

import type { SourceRepository } from '../publish/records.js';
import { gitEnv, openGitEnv } from '../shared/git-env.js';

/** Stable codes of a refused repository binding. */
export type RepositoryErrorCode = 'CODE_ROOT_NOT_GIT' | 'CODE_ROOT_NOT_REPOSITORY_ROOT' | 'CODE_REPOSITORY_INVALID' | 'CODE_REPOSITORY_MISMATCH';

/** The verified binding, recorded as `source_repository` of captured code. */
export type RepositoryIdentity = SourceRepository;

export class RepositoryError extends Error {
  declare readonly code: RepositoryErrorCode;

  constructor(code: RepositoryErrorCode, message: string) {
    super(message);
    this.name = 'RepositoryError';
    this.code = code;
  }
}

// "https://github.com/Owner/Repo.git", "git@github.com:Owner/Repo",
// "ssh://git@github.com/Owner/Repo.git" → "github.com/Owner/Repo".
// Credentials and ports are dropped; the host is lowercased, the path kept.
export function normalizeRepository(url: unknown): string | null {
  const text = String(url).trim();
  let host: string | undefined;
  let repoPath: string | undefined;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(text);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    let parsed: URL;
    try {
      parsed = new URL(text);
    } catch {
      return null;
    }
    if (!['https:', 'http:', 'ssh:', 'git:', 'git+ssh:'].includes(parsed.protocol)) return null;
    host = parsed.hostname;
    repoPath = decodeURIComponent(parsed.pathname);
  } else if (scp) {
    host = scp[1];
    repoPath = scp[2].replace(/[?#].*$/, '');
  } else {
    return null;
  }
  repoPath = repoPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '');
  if (!host || !repoPath || repoPath.split('/').some((part) => !part || part === '.' || part === '..')) return null;
  return `${host.toLowerCase()}/${repoPath}`;
}

/** An address that Git or a reader takes for a URL, and not for the short form `user@host:path`. */
const isUrl = (address: string): boolean => /^(?:https?:|[a-z][a-z0-9+.-]*:\/\/)/i.test(address);

/** Whether a URL has a password. One that cannot be read may have one. */
function urlHasPassword(address: string): boolean {
  try {
    return new URL(address).password !== '';
  } catch {
    return true;
  }
}

/** The same for `user@host:path`: the user ends at the first `@`, and one in the path is no user's. */
const shortFormHasPassword = (address: string): boolean => /^[^@/]*:[^@/]*@/.test(address);

/**
 * Whether an address, in any form, has a place where secrets are put: a password, a query or a fragment. The address
 * of a site's repository has none: a read token is stored as the site's credential.
 */
export function hasSecretPart(repository: string): boolean {
  const address = repository.trim();
  // A backslash or a space inside: what comes before the host is read in more than one way.
  if (/[?#\\\s]/.test(address)) return true;
  return isUrl(address) ? urlHasPassword(address) : shortFormHasPassword(address);
}

/** Refuses such an address; the message does not repeat it. */
export function refuseSecretPart(repository: string | null): void {
  if (repository === null || !hasSecretPart(repository)) return;
  const message =
    "The code repository's address has a password, a query or a fragment, or cannot be read. Name it without them.";
  throw new RepositoryError('CODE_REPOSITORY_INVALID', message);
}

// A printable form of a remote with any userinfo, query and fragment removed.
export function redactRemote(url: unknown): string {
  const withoutUser = String(url).replace(/^([a-z][a-z0-9+.-]*:\/\/)?.*@/is, '$1');
  return withoutUser.replace(/[?#].*$/s, '').replace(/\s+/g, '');
}

// What is written into a checkout's configuration as its `origin`: without the user of an HTTP address, which may be a
// token. The address only says which repository it is; a fetch uses the site's setting and its stored token.
export function originAddress(repository: string): string {
  refuseSecretPart(repository);
  const address = repository.trim();
  if (!/^https?:/i.test(address)) return address;
  const url = new URL(address);
  if (url.username === '') return address;
  url.username = '';
  return url.href;
}

// `signal` kills the git process when it fires (admin repository check).
async function gitAbortable(
  cwd: string,
  signal: AbortSignal | undefined,
  args: string[],
  base = gitEnv(cwd),
): Promise<string> {
  const env = { ...base, GIT_OPTIONAL_LOCKS: '0' };
  return (await promisify(execFile)('git', args, { cwd, env, ...(signal ? { signal } : {}) })).stdout.trim();
}

/** The root of the repository `folder` belongs to, which may be one above it: the caller compares. */
const topOf = (folder: string, signal?: AbortSignal): Promise<string> =>
  gitAbortable(folder, signal, ['rev-parse', '--show-toplevel'], openGitEnv());

// Verifies a site's code checkout against its configured repository.
// Returns { mode: 'remote' | 'local', identity } for provenance and status.
export async function verifyRepositoryBinding({ codeRoot, repository, signal }: { codeRoot: string; repository?: string | null; signal?: AbortSignal }): Promise<RepositoryIdentity> {
  refuseSecretPart(repository ?? null);
  const git = (cwd: string, ...args: string[]): Promise<string> => gitAbortable(cwd, signal, args);
  let top: string;
  try {
    top = await topOf(codeRoot, signal);
  } catch {
    throw new RepositoryError('CODE_ROOT_NOT_GIT', `The configured code root ${codeRoot} is not a Git checkout.`);
  }
  const [rootReal, topReal] = await Promise.all([realpath(codeRoot), realpath(top)]);
  if (rootReal !== topReal) {
    throw new RepositoryError('CODE_ROOT_NOT_REPOSITORY_ROOT', `The configured code root ${codeRoot} is inside the checkout ${top}; point code.root at the checkout root.`);
  }
  if (repository === null || repository === undefined) {
    return { mode: 'local', identity: `local:${rootReal}` };
  }
  const expected = normalizeRepository(repository);
  if (!expected) throw new RepositoryError('CODE_REPOSITORY_INVALID', `Cannot interpret the configured repository ${redactRemote(repository)}.`);
  let origin: string;
  try {
    origin = await git(codeRoot, 'remote', 'get-url', 'origin');
  } catch {
    throw new RepositoryError('CODE_REPOSITORY_MISMATCH', `The checkout ${codeRoot} has no "origin" remote, but the site is bound to ${expected}. Add the remote or set "code.repository": null for a local-only site.`);
  }
  const actual = normalizeRepository(origin);
  if (actual !== expected) {
    throw new RepositoryError('CODE_REPOSITORY_MISMATCH', `The checkout ${codeRoot} points at ${actual ?? redactRemote(origin)}, but the site is bound to ${expected}. Nothing was uploaded.`);
  }
  return { mode: 'remote', identity: expected };
}

/** What `alignCheckoutOrigin` did with the checkout's `origin`. */
export type OriginAlignment = 'added' | 'changed' | 'kept' | 'foreign' | 'no-checkout';

async function originOf(codeRoot: string): Promise<string | null> {
  try {
    return await gitAbortable(codeRoot, undefined, ['remote', 'get-url', 'origin']);
  } catch {
    return null;
  }
}

async function isCheckoutRoot(codeRoot: string): Promise<boolean> {
  try {
    const top = await topOf(codeRoot);
    return (await realpath(top)) === (await realpath(codeRoot));
  } catch {
    return false;
  }
}

/**
 * Points a server checkout's `origin` at the site's repository, so the binding check passes and a later
 * `code deploy --rev` can fetch (a checkout made from a bundle without a repository has no `origin`).
 * Adds a missing `origin`; replaces one only when it names `previous` (the repository the site had). An
 * `origin` naming any other repository is left alone (`foreign`): the binding check keeps refusing it.
 */
export async function alignCheckoutOrigin(input: {
  codeRoot: string;
  repository: string;
  previous?: string | null;
}): Promise<OriginAlignment> {
  refuseSecretPart(input.repository);
  const wanted = normalizeRepository(input.repository);
  if (wanted === null || !(await isCheckoutRoot(input.codeRoot))) return 'no-checkout';
  const origin = await originOf(input.codeRoot);
  if (origin === null) {
    await gitAbortable(input.codeRoot, undefined, ['remote', 'add', 'origin', originAddress(input.repository)]);
    return 'added';
  }
  const actual = normalizeRepository(origin);
  if (actual === wanted) return 'kept';
  if (input.previous == null || actual !== normalizeRepository(input.previous)) return 'foreign';
  await gitAbortable(input.codeRoot, undefined, ['remote', 'set-url', 'origin', originAddress(input.repository)]);
  return 'changed';
}
