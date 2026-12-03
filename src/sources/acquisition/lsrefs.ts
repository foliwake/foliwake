// Branch → commit with ONE smart-HTTP protocol-v2 `ls-refs` request (design
// §2.3 step 1; spike lsrefs.ts). Strict pkt-line parsing; no git binary.
// Failures (GAC-4, GAC-5):
// - a repository that answers but has no such branch: SOURCE_UNAVAILABLE,
//   retryable: false, "repository reachable, branch not found";
// - 404 (or 401/403 anonymous on some forges): "repository not found or
//   not accessible with this token" — distinct text, never confused with a
//   missing branch;
// - a redirect (renamed or moved repository) is never followed: it may need
//   an explicit transfer of the source binding, not only an address edit;
// - a SHA-256 repository: SOURCE_UNSUPPORTED (v1).
import { type ClientContext, drain, readAll, request } from './client.js';
import { fail } from './errors.js';

const pkt = (s: string): string => (Buffer.byteLength(s) + 4).toString(16).padStart(4, '0') + s;

export function lsRefsBody(branch: string): Buffer {
  return Buffer.from(`${pkt('command=ls-refs\n')}${pkt('object-format=sha1\n')}0001${pkt(`ref-prefix refs/heads/${branch}\n`)}0000`);
}

/** The commit of exactly refs/heads/<branch>, or null when the branch is absent. */
export function parseLsRefs(body: Buffer, branch: string): string | null {
  let at = 0;
  let found: string | null = null;
  for (;;) {
    if (at + 4 > body.length) throw fail('SOURCE_UNAVAILABLE', 'ls-refs: truncated response', { retryable: true });
    const lenText = body.subarray(at, at + 4).toString('latin1');
    if (!/^[0-9a-f]{4}$/.test(lenText)) throw fail('SOURCE_UNAVAILABLE', 'ls-refs: malformed response', { retryable: true });
    const len = Number.parseInt(lenText, 16);
    if (len === 0) {
      at += 4;
      break;
    }
    if (len < 5 || at + len > body.length) throw fail('SOURCE_UNAVAILABLE', 'ls-refs: malformed response', { retryable: true });
    const line = body.subarray(at + 4, at + len).toString('utf8').replace(/\n$/, '');
    at += len;
    if (line.startsWith('ERR ')) {
      if (/object-format|sha256/i.test(line)) throw fail('SOURCE_UNSUPPORTED', 'the repository uses SHA-256 object ids, which this version does not support', { retryable: false });
      throw fail('SOURCE_UNAVAILABLE', 'ls-refs: the server reported an error', { retryable: true });
    }
    const m = /^([0-9a-f]{40}|[0-9a-f]{64}) (\S+)( .*)?$/.exec(line);
    if (!m) throw fail('SOURCE_UNAVAILABLE', 'ls-refs: unexpected line', { retryable: true });
    if ((m[1] as string).length === 64) throw fail('SOURCE_UNSUPPORTED', 'the repository uses SHA-256 object ids, which this version does not support', { retryable: false });
    if (m[2] === `refs/heads/${branch}`) found = m[1] as string;
  }
  if (at !== body.length) throw fail('SOURCE_UNAVAILABLE', 'ls-refs: trailing data', { retryable: true });
  return found;
}

export interface LsRefsTarget {
  /** https://host/<path> without `.git`. */
  repository: string;
  branch: string;
  /** Authorization header value (Basic …) or null. */
  authorization: string | null;
  principal: string;
  concurrency: number;
  /** Extra text for a refused redirect (GitLab: the R4-OD1 fix). */
  redirectFix: string;
}

export async function lsRefs(ctx: ClientContext, target: LsRefsTarget): Promise<string> {
  const url = `${target.repository}.git/git-upload-pack`;
  const response = await request(ctx, {
    url,
    method: 'POST',
    headers: { 'git-protocol': 'version=2', 'content-type': 'application/x-git-upload-pack-request', accept: 'application/x-git-upload-pack-result', ...(target.authorization ? { authorization: target.authorization } : {}) },
    body: lsRefsBody(target.branch),
    principal: target.principal,
    concurrency: target.concurrency,
  });
  const host = response.url.host;
  const status = response.status;
  // The status first: an error page is never read (its size cannot turn a refusal into a limit error).
  if (status !== 200) drain(response);
  const body = status === 200 ? await readAll(response, 1024 * 1024) : Buffer.alloc(0);
  if (status >= 300 && status < 400) throw fail('SOURCE_UNAVAILABLE', `https://${host} redirected the repository request (it may have been renamed or moved). Redirects are never followed: ${target.redirectFix} A new address may require an explicit transfer of the source binding, not only an address edit.`, { retryable: false });
  if (status === 401) throw fail('SOURCE_UNAUTHORIZED', `https://${host} requires authentication for this repository, or refused the token`, { retryable: false });
  if (status === 403) throw fail('SOURCE_FORBIDDEN', `https://${host} refused access to this repository`, { retryable: false });
  if (status === 404) throw fail('SOURCE_UNAVAILABLE', `repository not found or not accessible with this token (https://${host})`, { retryable: false });
  if (status !== 200) throw fail('SOURCE_UNAVAILABLE', `https://${host} answered HTTP ${status} to ls-refs`, { retryable: status >= 500 || status === 408 });
  const commit = parseLsRefs(body, target.branch);
  if (!commit) throw fail('SOURCE_UNAVAILABLE', `the repository is reachable but has no branch "${target.branch}" (https://${host}); check the branch name — the job is not retried automatically`, { retryable: false });
  return commit;
}
