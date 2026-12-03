// GitLab provider (gitlab.com and self-managed with an explicit provider;
// design §2.4, GA-2, GAQ-6). Host set: exactly the repository host. ANY
// redirect is refused (R4-OD1: configure the final HTTPS repository
// address). The result is the same as on GitHub: the Git tree, verified by
// recomputed tree ids, with every archive entry checked against the listing
// and repaired by blob id — export attributes never change it.
//
// Differences from GitHub that matter to callers:
// - the tree API reports no blob sizes: `size` is null until a blob is
//   stored (the per-blob cap is enforced while streaming);
// - the root tree id is computed from the root's entries (the commit API
//   has no tree id);
// - listings are paginated (keyset `Link: rel="next"` when the server offers
//   it, else `X-Next-Page`); both are bounded by maxTreeEntries and the job's
//   request budget.
import { type HttpResponse, drain, request } from './client.js';
import { fail } from './errors.js';
import { type TreeRow, SHA1_HEX, treeIdOf } from './githash.js';
import { lsRefs } from './lsrefs.js';
import { type FolderTree, type ProviderAdapter, type ProviderContext, encodePath, folderRelative, getJson, isRecord, restFailure, tooManyEntries, subtreeIndex } from './provider.js';

const REDIRECT_FIX = 'Configure the final HTTPS repository address of the GitLab project (the address the server does not redirect).';

const api = (p: ProviderContext): string => `https://${p.request.host}${p.request.port ? `:${p.request.port}` : ''}/api/v4/projects/${encodeURIComponent(p.request.path)}`;
const headers = (p: ProviderContext): Record<string, string> => (p.token ? { authorization: `Bearer ${p.token}` } : {});

interface GlEntry {
  id: string;
  name: string;
  type: 'blob' | 'tree' | 'commit';
  path: string;
  mode: string;
}

function parseEntries(json: unknown): GlEntry[] {
  if (!Array.isArray(json)) throw fail('SOURCE_UNAVAILABLE', 'the GitLab host answered an unexpected tree listing', { retryable: true });
  return json.map((e) => {
    if (!isRecord(e) || typeof e.id !== 'string' || !SHA1_HEX.test(e.id) || typeof e.name !== 'string' || typeof e.path !== 'string' || typeof e.mode !== 'string' || (e.type !== 'blob' && e.type !== 'tree' && e.type !== 'commit')) throw fail('SOURCE_UNAVAILABLE', 'the GitLab host answered an unexpected tree entry', { retryable: true });
    return { id: e.id, name: e.name, type: e.type, path: e.path, mode: e.mode };
  });
}

// The next page of a listing from the response headers (only our own endpoint, our own parameters).
function nextPage(response: HttpResponse): { page_token?: string; page?: string } | null {
  const link = response.headers.link;
  if (link) {
    for (const part of link.split(',')) {
      const m = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part);
      if (!m) continue;
      try {
        const u = new URL(m[1] as string);
        const token = u.searchParams.get('page_token');
        if (token !== null) return { page_token: token };
        const page = u.searchParams.get('page');
        if (page !== null && /^\d{1,9}$/.test(page)) return { page };
      } catch {
        // ignore a malformed link
      }
    }
  }
  const page = response.headers['x-next-page'];
  return page && /^\d{1,9}$/.test(page) ? { page } : null;
}

/** Every entry of one tree listing (all pages). `path` '' = the repository root. */
async function listAll(p: ProviderContext, commit: string, path: string, recursive: boolean, max: number, onMissing: () => GlEntry[] | null = () => null): Promise<GlEntry[] | null> {
  const out: GlEntry[] = [];
  let cursor: { page_token?: string; page?: string } | null = {};
  while (cursor !== null) {
    const q = new URLSearchParams({ ref: commit, per_page: '100', pagination: 'keyset', ...(path ? { path } : {}), ...(recursive ? { recursive: 'true' } : {}) });
    if (cursor.page_token) q.set('page_token', cursor.page_token);
    if (cursor.page) {
      q.delete('pagination');
      q.set('page', cursor.page);
    }
    const url = `${api(p)}/repository/tree?${q}`;
    const { json, response } = await getJson(p, url, headers(p), 'the tree listing', { pinned: true, max: 16 * 1024 * 1024, redirectFix: REDIRECT_FIX, onStatus: (s) => (s === 404 && out.length === 0 ? null : undefined) });
    if (json === null) return onMissing();
    out.push(...parseEntries(json));
    if (out.length > max) throw tooManyEntries(max);
    cursor = nextPage(response);
  }
  return out;
}

export const gitlab: ProviderAdapter = {
  id: 'gitlab',
  archiveBucket(p) {
    const perMinute = p.request.host === 'gitlab.com' ? p.options.gitlabArchivePerMinute : p.options.selfManagedArchivePerMinute;
    return perMinute === null ? null : { name: 'archive', capacity: perMinute, perMinute };
  },

  async resolve(p) {
    const user = p.request.auth?.username ?? 'oauth2';
    return lsRefs(p.client, {
      repository: p.request.repository,
      branch: p.request.branch,
      authorization: p.token ? `Basic ${Buffer.from(`${user}:${p.token}`).toString('base64')}` : null,
      principal: p.principal,
      concurrency: p.concurrency,
      redirectFix: REDIRECT_FIX,
    });
  },

  async folderTree(p, commit): Promise<FolderTree> {
    const sub = p.request.subfolder;
    const segments = sub === '' ? [] : sub.split('/');
    const name = segments.pop();
    const parent = segments.join('/');
    const entries = await listAll(p, commit, parent, false, p.options.maxTreeEntries);
    if (entries === null) return { kind: 'missing' };
    if (name === undefined) {
      // The root tree id is computed from the root's entries (the commit API has none); the
      // listing of the root is then verified against it like any other.
      const id = treeIdOf(entries.map((e) => ({ name: e.name, mode: e.mode, type: e.type, oid: e.id })));
      if (id === null) throw fail('SOURCE_UNAVAILABLE', 'the GitLab host answered an unexpected root listing', { retryable: true });
      return { kind: 'tree', oid: id };
    }
    const hit = entries.find((e) => e.name === name);
    if (!hit) return { kind: 'missing' };
    return hit.type === 'tree' ? { kind: 'tree', oid: hit.id } : { kind: hit.type };
  },

  async listTree(p, commit, treeOid, previous) {
    const sub = p.request.subfolder;
    const max = p.options.maxTreeEntries;
    const toRow = (e: GlEntry): TreeRow => {
      const rel = folderRelative(sub, e.path);
      if (rel === null || rel === '') throw fail('SOURCE_UNAVAILABLE', 'the GitLab host listed an entry outside the configured folder', { retryable: true });
      return { path: rel, mode: e.mode, type: e.type, oid: e.id, size: null };
    };
    if (!previous) {
      const all = await listAll(p, commit, sub, true, max);
      if (all === null) throw fail('SOURCE_UNAVAILABLE', 'the GitLab host no longer finds the folder of the pinned commit', { retryable: true });
      return all.map(toRow);
    }
    // Incremental walk: unchanged child subtrees are copied from the stored listing; changed ones
    // are listed one level at a time (cost bounded by the changed subtrees).
    const prevTrees = new Map(previous.filter((r) => r.type === 'tree').map((r) => [r.path, r.oid]));
    const under = subtreeIndex(previous);
    const rows: TreeRow[] = [];
    const queue: string[] = [sub];
    while (queue.length > 0) {
      const dir = queue.shift() as string;
      const level = await listAll(p, commit, dir, false, max);
      if (level === null) throw fail('SOURCE_UNAVAILABLE', 'the GitLab host no longer finds a folder of the pinned commit', { retryable: true });
      for (const e of level) {
        const row = toRow(e);
        rows.push(row);
        if (row.type !== 'tree') continue;
        if (prevTrees.get(row.path) === row.oid) rows.push(...under(row.path));
        else queue.push(e.path);
      }
      if (rows.length > max) throw tooManyEntries(max);
    }
    void treeOid;
    return rows;
  },

  async openBlob(p, _commit, row): Promise<HttpResponse> {
    // By blob id: the request itself is content-addressed.
    const response = await request(p.client, { url: `${api(p)}/repository/blobs/${row.oid}/raw`, headers: headers(p), principal: p.token ? p.principal : 'anon', concurrency: p.concurrency });
    if (response.status !== 200) {
      drain(response);
      throw restFailure(response, 'a file', { pinned: true, redirectFix: REDIRECT_FIX });
    }
    return response;
  },

  async openArchive(p, commit) {
    const q = new URLSearchParams({ sha: commit, include_lfs_blobs: 'false', ...(p.request.subfolder ? { path: p.request.subfolder } : {}) });
    const bucket = this.archiveBucket(p);
    const response = await request(p.client, { url: `${api(p)}/repository/archive.tar.gz?${q}`, headers: headers(p), principal: p.token ? p.principal : 'anon', concurrency: p.concurrency, ...(bucket ? { bucket } : {}) });
    if (response.status !== 200) {
      drain(response);
      throw restFailure(response, 'the archive', { pinned: true, redirectFix: REDIRECT_FIX });
    }
    return { body: response.body, scope: p.request.subfolder ? ('subfolder' as const) : ('repository' as const) };
  },

  async archiveEstimate() {
    return null; // GitLab sends no size for archives; the caller estimates per file
  },
};

export { encodePath };
