// GitHub provider (github.com only; design §2.3, GA-1). Fixed hosts:
//   github.com                 smart-HTTP ls-refs (Basic x-access-token:<token>)
//   api.github.com             REST (Bearer)
//   codeload.github.com        archive bytes — NEVER with a token
//   raw.githubusercontent.com  per-file bytes (Bearer; private repositories [U])
// GitHub Enterprise Server is not supported (request.ts refuses it).
import { type HttpResponse, drain, request } from './client.js';
import { fail } from './errors.js';
import { type TreeRow, SHA1_HEX } from './githash.js';
import { lsRefs } from './lsrefs.js';
import { type FolderTree, type ProviderAdapter, type ProviderContext, encodePath, getJson, isRecord, repoPathOf, restFailure, tooManyEntries, subtreeIndex } from './provider.js';

const API = 'https://api.github.com';
const CODELOAD = 'codeload.github.com';
const CONTENTS_CAP = 1000;

function apiHeaders(p: ProviderContext, accept = 'application/vnd.github+json'): Record<string, string> {
  return { accept, 'x-github-api-version': '2022-11-28', ...(p.token ? { authorization: `Bearer ${p.token}` } : {}) };
}

const repo = (p: ProviderContext): string => `${API}/repos/${encodePath(p.request.path)}`;

interface GhTree {
  rows: TreeRow[];
  truncated: boolean;
}

function parseTree(json: unknown, prefix: string): GhTree {
  if (!isRecord(json) || !Array.isArray(json.tree) || typeof json.truncated !== 'boolean') throw fail('SOURCE_UNAVAILABLE', 'https://api.github.com answered an unexpected tree listing', { retryable: true });
  const rows: TreeRow[] = [];
  for (const e of json.tree) {
    if (!isRecord(e) || typeof e.path !== 'string' || typeof e.mode !== 'string' || typeof e.sha !== 'string' || (e.type !== 'blob' && e.type !== 'tree' && e.type !== 'commit')) throw fail('SOURCE_UNAVAILABLE', 'https://api.github.com answered an unexpected tree entry', { retryable: true });
    rows.push({ path: prefix + e.path, mode: e.mode, type: e.type, oid: e.sha, size: e.type === 'blob' && typeof e.size === 'number' ? e.size : null });
  }
  return { rows, truncated: json.truncated };
}

async function tree(p: ProviderContext, oid: string, recursive: boolean, prefix: string): Promise<GhTree> {
  const { json } = await getJson(p, `${repo(p)}/git/trees/${oid}${recursive ? '?recursive=1' : ''}`, apiHeaders(p), 'the tree listing', { pinned: true, max: 64 * 1024 * 1024 });
  return parseTree(json, prefix);
}

export const github: ProviderAdapter = {
  id: 'github',
  archiveBucket: () => null,

  async resolve(p) {
    const user = p.request.auth?.username ?? 'x-access-token';
    return lsRefs(p.client, {
      repository: p.request.repository,
      branch: p.request.branch,
      authorization: p.token ? `Basic ${Buffer.from(`${user}:${p.token}`).toString('base64')}` : null,
      principal: p.principal,
      concurrency: p.concurrency,
      redirectFix: 'Configure the repository\'s current https://github.com/<owner>/<repository> address.',
    });
  },

  async folderTree(p, commit): Promise<FolderTree> {
    if (p.request.subfolder === '') {
      const { json } = await getJson(p, `${repo(p)}/git/commits/${commit}`, apiHeaders(p), 'the commit', { pinned: true });
      const sha = isRecord(json) && isRecord(json.tree) ? json.tree.sha : undefined;
      if (typeof sha !== 'string' || !SHA1_HEX.test(sha)) throw fail('SOURCE_UNAVAILABLE', 'https://api.github.com answered an unexpected commit', { retryable: true });
      return { kind: 'tree', oid: sha };
    }
    const segments = p.request.subfolder.split('/');
    const name = segments.pop() as string;
    const parent = segments.join('/');
    // One Contents call on the parent directory at the commit.
    const { json } = await getJson(p, `${repo(p)}/contents/${encodePath(parent)}?ref=${commit}`, apiHeaders(p), 'the folder listing', { pinned: true, onStatus: (s) => (s === 404 ? null : undefined) });
    if (json === null) return { kind: 'missing' };
    if (!Array.isArray(json)) return { kind: 'missing' }; // the parent is a file
    if (json.length < CONTENTS_CAP) {
      const hit = json.find((e) => isRecord(e) && e.name === name);
      if (!isRecord(hit)) return { kind: 'missing' };
      if (typeof hit.sha !== 'string' || !SHA1_HEX.test(hit.sha)) throw fail('SOURCE_UNAVAILABLE', 'https://api.github.com answered an unexpected folder entry', { retryable: true });
      if (hit.type === 'dir') return { kind: 'tree', oid: hit.sha };
      return { kind: hit.type === 'submodule' ? 'commit' : 'blob' };
    }
    // The parent has 1,000+ entries (Contents cap): walk commit → root tree → one tree per segment.
    const root = await this.folderTree({ ...p, request: { ...p.request, subfolder: '' } }, commit);
    if (root.kind !== 'tree') return root;
    let oid = root.oid;
    const all = p.request.subfolder.split('/');
    for (let i = 0; i < all.length; i += 1) {
      const level = await tree(p, oid, false, '');
      if (level.truncated) throw fail('SOURCE_LIMIT_EXCEEDED', 'a parent folder of the configured subfolder is too large to list', { retryable: false });
      const hit = level.rows.find((r) => r.path === all[i]);
      if (!hit) return { kind: 'missing' };
      if (hit.type !== 'tree') return { kind: hit.type };
      oid = hit.oid;
    }
    return { kind: 'tree', oid };
  },

  async listTree(p, _commit, treeOid, previous) {
    const max = p.options.maxTreeEntries;
    const full = await tree(p, treeOid, true, '');
    if (!full.truncated) {
      if (full.rows.length > max) throw tooManyEntries(max);
      return full.rows;
    }
    // Truncated (100,000 entries / 7 MB): incremental walk. Unchanged child subtrees (same tree id
    // as in the stored listing) are copied from it; changed ones are listed recursively when that
    // fits, otherwise one level at a time.
    const prevTrees = new Map((previous ?? []).filter((r) => r.type === 'tree').map((r) => [r.path, r.oid]));
    const under = subtreeIndex(previous);
    const rows: TreeRow[] = [];
    const queue: Array<{ oid: string; prefix: string; tryRecursive: boolean }> = [{ oid: treeOid, prefix: '', tryRecursive: false }];
    while (queue.length > 0) {
      const next = queue.shift() as { oid: string; prefix: string; tryRecursive: boolean };
      if (next.tryRecursive) {
        const sub = await tree(p, next.oid, true, next.prefix);
        if (!sub.truncated) {
          rows.push(...sub.rows);
          if (rows.length > max) throw tooManyEntries(max);
          continue;
        }
      }
      const level = await tree(p, next.oid, false, next.prefix);
      if (level.truncated) throw fail('SOURCE_LIMIT_EXCEEDED', 'a single directory exceeds the GitHub tree listing limit', { retryable: false });
      for (const r of level.rows) {
        rows.push(r);
        if (r.type !== 'tree') continue;
        if (prevTrees.get(r.path) === r.oid) rows.push(...under(r.path));
        else queue.push({ oid: r.oid, prefix: `${r.path}/`, tryRecursive: true });
      }
      if (rows.length > max) throw tooManyEntries(max);
    }
    return rows;
  },

  async openBlob(p, commit, row, fallback): Promise<HttpResponse> {
    const url = fallback ? `${repo(p)}/git/blobs/${row.oid}` : `https://raw.githubusercontent.com/${encodePath(p.request.path)}/${commit}/${encodePath(repoPathOf(p.request.subfolder, row.path))}`;
    const headers = fallback ? apiHeaders(p, 'application/vnd.github.raw+json') : p.token ? { authorization: `Bearer ${p.token}` } : {};
    const response = await request(p.client, { url, headers, principal: p.token ? p.principal : 'anon', concurrency: p.concurrency });
    if (response.status !== 200) {
      drain(response);
      throw restFailure(response, 'a file', { pinned: true });
    }
    return response;
  },

  async openArchive(p, commit) {
    const [owner, name] = p.request.path.split('/') as [string, string];
    const codeload = async (href: string): Promise<HttpResponse> =>
      // Never a token to codeload.
      request(p.client, { url: href, headers: { accept: 'application/x-gzip, application/gzip, application/octet-stream' }, principal: 'anon', concurrency: p.concurrency });
    if (!p.token) {
      // Public repositories go to codeload directly (one request).
      const r = await codeload(`https://${CODELOAD}/${encodePath(p.request.path)}/legacy.tar.gz/${commit}`);
      if (r.status !== 200) {
        drain(r);
        throw restFailure(r, 'the archive', { pinned: true });
      }
      return { body: r.body, scope: 'repository' as const };
    }
    for (let attempt = 0; ; attempt += 1) {
      const r1 = await request(p.client, { url: `${repo(p)}/tarball/${commit}`, headers: apiHeaders(p), principal: p.principal, concurrency: p.concurrency });
      const location = r1.headers.location ?? null;
      drain(r1);
      if (location !== null) {
        // The signed Location and every part of it are secrets BEFORE anything can log or reuse it.
        p.client.secrets.addEngineSecret(location);
        try {
          const u = new URL(location);
          p.client.secrets.addEngineSecret(`${u.pathname}${u.search}`, u.search.slice(1), ...[...u.searchParams.values()].filter((v) => v.length >= 3));
        } catch {
          // not a URL: refused below
        }
      }
      if (r1.status !== 302 && r1.status !== 301 && r1.status !== 307 && r1.status !== 303) throw r1.status === 200 ? fail('SOURCE_UNAVAILABLE', 'https://api.github.com answered the archive request without the expected redirect', { retryable: true }) : restFailure(r1, 'the archive', { pinned: true });
      let next: URL;
      try {
        next = new URL(location ?? '');
      } catch {
        throw fail('SOURCE_UNAVAILABLE', 'https://api.github.com redirected the archive request to an invalid address', { retryable: true });
      }
      const path = new RegExp(`^/${owner.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/(legacy\\.)?tar\\.gz/${commit}$`, 'i');
      // The one cross-host hop: exactly codeload, the same repository, exactly the pinned commit.
      if (next.protocol !== 'https:' || next.hostname !== CODELOAD || next.port !== '' || next.username || next.password || !path.test(next.pathname)) throw fail('SOURCE_UNAVAILABLE', 'https://api.github.com redirected the archive request to an unexpected address; it was not contacted', { retryable: false });
      const r2 = await codeload(next.href);
      if (r2.status === 200) return { body: r2.body, scope: 'repository' as const };
      drain(r2);
      // An expired signed URL: the API request is repeated once (counted against the budgets).
      if ((r2.status === 403 || r2.status === 404) && attempt === 0) continue;
      throw restFailure(r2, 'the archive', { pinned: true });
    }
  },

  async archiveEstimate(p) {
    // GET /repos/{o}/{r}: `size` in KiB (approximate size of the whole repository).
    const { json } = await getJson(p, repo(p), apiHeaders(p), 'the repository', { pinned: false });
    return isRecord(json) && typeof json.size === 'number' && json.size >= 0 ? json.size * 1024 : null;
  },
};
