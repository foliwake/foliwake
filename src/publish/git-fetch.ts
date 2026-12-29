// One commit fetched into a site's code checkout from the site's configured repository, so a server can
// release code that CI names by its SHA (`code deploy --rev`, `branch update --rev`) without a person
// pushing it there first. Only the named commit is fetched; no branch, tag or remote is changed, and the
// capture (./git.ts) still reads the inputs from that exact commit. branchTips() and isAncestor() let the
// caller fetch a branch's tip instead and check that the commit is on that branch. The caller then remembers what
// it fetched (./git-kept.ts), or the next fetch would bring all of it again.
//
// Over HTTPS only (the image has Git but no SSH client): a repository named as git@host:owner/repo or
// ssh://… is fetched from https://host/owner/repo.git. Plain HTTP is accepted for a loopback host only.
// A token, when there is one, goes as an HTTP header in Git's environment (never in the URL or the
// command line): `Authorization: Basic base64("x-access-token:<token>")`, which GitHub accepts for
// fine-grained personal access tokens and app installation tokens. The header is bound to the
// repository's URL, so a redirect to another host does not carry it.
import { execFile } from 'node:child_process';

import { gitEnv } from '../shared/git-env.js';
import { hasSecretPart } from '../sites/repository.js';
import { PublishError } from './errors.js';

const SHA = /^[0-9a-f]{40}$/;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const FETCH_TIMEOUT_MS = 5 * 60 * 1000;

export interface FetchCommitInput {
  /** The site's code checkout. */
  cwd: string;
  /** The site's configured repository (`code.repository`). */
  repository: string;
  /** The full commit SHA. */
  sha: string;
  /** A read token for the repository, or null for a public one. */
  token: string | null;
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Without system and global configuration: what a server's fetch depends on is in the engine. */
const NO_CONFIG = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };

export interface GitOptions {
  /** More of Git's environment (default: NO_CONFIG). */
  extra?: NodeJS.ProcessEnv;
  /** What Git reads on its standard input. */
  input?: string;
}

/** One Git command on the checkout `cwd`, and on no other repository; answers how it ended, never rejects. */
export function runGit(cwd: string, args: readonly string[], options: GitOptions = {}): Promise<GitResult> {
  const { extra = NO_CONFIG, input } = options;
  return new Promise((resolve) => {
    const env = { ...gitEnv(cwd), ...extra };
    const limits = { cwd, env, timeout: FETCH_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 };
    const child = execFile('git', args, limits, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
    // Git may end before it has read everything: its exit code tells.
    child.stdin?.on('error', () => {});
    if (input !== undefined) child.stdin?.end(input);
  });
}

/** Whether the checkout has this commit already. */
export async function hasCommit(cwd: string, sha: string): Promise<boolean> {
  if (!SHA.test(sha)) return false;
  const found = await runGit(cwd, ['cat-file', '-e', `${sha}^{commit}`]);
  return found.code === 0;
}

/** `git@github.com:owner/repo`: a dotted host name, then a path. */
const scpForm = (text: string) => /^(?:[^@/\s]+@)?([a-z0-9-]+(?:\.[a-z0-9-]+)+):([^:/][^:\s]*)$/i.exec(text);

function httpsOfPath(host: string, repoPath: string): string {
  const clean = repoPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '');
  return `https://${host.toLowerCase()}/${clean}.git`;
}

/** The URL a repository is fetched from: https, http on loopback; null when it cannot be fetched. */
export function fetchUrlOf(repository: string): string | null {
  if (hasSecretPart(repository)) return null;
  const text = repository.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    const scp = scpForm(text);
    return scp ? httpsOfPath(scp[1], scp[2]) : null;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol === 'ssh:' || url.protocol === 'git+ssh:') return httpsOfPath(url.hostname, url.pathname);
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.protocol === 'https:') return url.href;
  if (url.protocol === 'http:') return LOOPBACK.has(url.hostname) ? url.href : null;
  return null;
}

/** Git's configuration for this one fetch, as environment entries (GIT_CONFIG_COUNT, Git 2.31+). */
function fetchConfig(url: string, token: string | null): Array<[string, string]> {
  const scheme = new URL(url).protocol.slice(0, -1);
  const entries: Array<[string, string]> = [
    ['credential.helper', ''],
    ['protocol.allow', 'never'],
    [`protocol.${scheme}.allow`, 'always'],
    ['http.followRedirects', 'initial'],
    // One pack per fetch, visible only when complete: a fetch that is killed leaves no half of a commit.
    ['fetch.unpackLimit', '1'],
  ];
  if (token !== null) {
    const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
    entries.push([`http.${url}.extraHeader`, `Authorization: Basic ${basic}`]);
  }
  return entries;
}

function configEnv(entries: Array<[string, string]>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

/** Git's first error line, without the token should Git ever print it. */
function firstLine(stderr: string, token: string | null): string {
  const line = stderr.split('\n').find((text) => /^(fatal|error|remote):/.test(text.trim())) ?? stderr.split('\n')[0] ?? '';
  return token ? line.replaceAll(token, '***') : line.trim();
}

/** The URL and Git environment of one request to the repository; refuses an unusable repository URL. */
export function remoteOf(repository: string, token: string | null): { url: string; env: NodeJS.ProcessEnv } {
  const url = fetchUrlOf(repository);
  if (url === null) {
    const message = 'The site\'s code repository cannot be fetched: it needs an https:// URL (or git@host:owner/repo).';
    throw new PublishError('CODE_FETCH_UNAVAILABLE', message);
  }
  return { url, env: { ...NO_CONFIG, ...configEnv(fetchConfig(url, token)) } };
}

/**
 * Fetches `sha` from the repository into the checkout; afterwards the checkout has exactly that commit.
 * Refuses an unusable repository URL; a failed fetch names Git's reason, never the token.
 */
export async function fetchCommit({ cwd, repository, sha, token }: FetchCommitInput): Promise<void> {
  if (!SHA.test(sha)) throw new PublishError('PUBLISH_BAD_REQUEST', 'A commit is fetched by its full 40-hex SHA.');
  const { url, env } = remoteOf(repository, token);
  // Git would clean in the background after a fetch, without our lock: ./git-clean.ts does it instead.
  const quiet = ['--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--no-auto-maintenance'];
  const args = ['fetch', ...quiet, url, sha];
  const result = await runGit(cwd, args, { extra: env });
  if (result.code !== 0) {
    const reason = firstLine(result.stderr, token);
    throw new PublishError('CODE_FETCH_FAILED', `Commit ${sha} could not be fetched from ${url}: ${reason}`);
  }
  if (!(await hasCommit(cwd, sha))) {
    throw new PublishError('CODE_FETCH_FAILED', `The fetch from ${url} did not bring commit ${sha}.`);
  }
}

export interface BranchTipsInput {
  cwd: string;
  repository: string;
  /** Branch names, without `refs/heads/`. */
  branches: readonly string[];
  token: string | null;
}

/** `<sha>\t<ref>` lines of ls-remote, kept only for refs named exactly (its patterns also match by tail). */
function tipsOf(listing: string, refs: ReadonlySet<string>): Map<string, string> {
  const tips = new Map<string, string>();
  for (const line of listing.split('\n')) {
    const [sha, ref] = line.split('\t');
    if (ref && refs.has(ref) && SHA.test(sha)) tips.set(ref.slice('refs/heads/'.length), sha);
  }
  return tips;
}

/** The current tip of each branch the repository has (branch name → SHA); a missing branch is absent. */
export async function branchTips({ cwd, repository, branches, token }: BranchTipsInput): Promise<Map<string, string>> {
  const { url, env } = remoteOf(repository, token);
  const refs = new Set(branches.map((branch) => `refs/heads/${branch}`));
  const result = await runGit(cwd, ['ls-remote', '--heads', url, ...refs], { extra: env });
  if (result.code !== 0) {
    const reason = firstLine(result.stderr, token);
    throw new PublishError('CODE_FETCH_FAILED', `The branches of ${url} could not be listed: ${reason}`);
  }
  return tipsOf(result.stdout, refs);
}

const SHORT_SHA = /^[0-9a-f]{4,39}$/;

/**
 * The full SHA of the one commit of the checkout whose SHA starts with `prefix`; null when there is none, or
 * several. Objects only: a ref that happens to be named like the prefix is never read.
 */
export async function commitOfPrefix(cwd: string, prefix: string): Promise<string | null> {
  if (!SHORT_SHA.test(prefix)) return null;
  const listed = await runGit(cwd, ['rev-parse', `--disambiguate=${prefix}`]);
  const commits: string[] = [];
  for (const sha of listed.stdout.split('\n').filter((line) => SHA.test(line))) {
    const type = await runGit(cwd, ['cat-file', '-t', sha]);
    if (type.stdout.trim() === 'commit') commits.push(sha);
  }
  return commits.length === 1 ? commits[0] : null;
}

/** Whether commit `sha` is `tip` or one of its ancestors; false when the checkout lacks either. */
export async function isAncestor(cwd: string, sha: string, tip: string): Promise<boolean> {
  if (!SHA.test(sha) || !SHA.test(tip)) return false;
  const found = await runGit(cwd, ['merge-base', '--is-ancestor', sha, tip]);
  return found.code === 0;
}
