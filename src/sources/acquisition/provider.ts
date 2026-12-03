// Engine-internal provider adapter interface (design §2.2) and helpers
// shared by the GitHub and GitLab adapters.
import type { Readable } from 'node:stream';

import { type ClientContext, type HttpResponse, drain, readJson, request } from './client.js';
import { fail } from './errors.js';
import type { TreeRow } from './githash.js';
import type { BucketSpec } from './ledger.js';
import type { CheckedRepositoryRequest } from './request.js';

/** Operator knobs of the acquisition (all provisional / experimental; design §2.5, Q7/GAQ-7). */
export interface AcquisitionOptions {
  /** Per-file is a candidate up to this many changed files (experimental, GA-3). */
  perFileMaxFiles: number;
  /** … and up to this many changed bytes (experimental). */
  perFileMaxBytes: number;
  /** Time model of per-file downloads (files per second). */
  filesPerSecond: number;
  /** Time model of archive downloads (bytes per second). */
  bytesPerSecond: number;
  /** Time model: fixed cost of one archive (generation, redirect), seconds (experimental). */
  archiveSetupSeconds: number;
  /** Requests kept in reserve of a host window: max(minimum, fraction × limit). */
  hostReserveFraction: number;
  hostReserveMinimum: number;
  /** Entries of one folder listing at most (else SOURCE_LIMIT_EXCEEDED, never a partial tree). */
  maxTreeEntries: number;
  /** Stored objects per binding (bytes). */
  maxCacheBytes: number;
  /** Results kept per binding (current included). */
  keepResults: number;
  /** Per-blob cap; null: max(maxPageBytes, maxMediaBytes). */
  maxBlobBytes: number | null;
  /** A throttling response is retried once inline when its wait is at most this (ms). */
  maxInlineRetryAfterMs: number;
  /** Per-chunk idle timeout (ms). */
  idleMs: number;
  /** Concurrency per host family. */
  githubConcurrency: number;
  gitlabConcurrency: number;
  /** gitlab.com archive endpoint: requests per minute (documented 5). */
  gitlabArchivePerMinute: number;
  /** Self-managed GitLab archive bucket per minute (null: none). */
  selfManagedArchivePerMinute: number | null;
  /** Inflate guard: max ratio; inflated bytes are capped by the temp budget and 4 GiB. */
  maxInflateRatio: number;
  /** Archive bytes per stored file when nothing better is known (GitLab estimate). */
  archiveBytesPerFileEstimate: number;
  /** Other bindings' cache directories are removed after this many days. */
  orphanBindingDays: number;
  /** Per-source override (tests; open configuration choice): force a method. */
  method: 'auto' | 'per-file' | 'archive';
}

export const DEFAULT_ACQUISITION_OPTIONS: Readonly<AcquisitionOptions> = Object.freeze({
  perFileMaxFiles: 300,
  perFileMaxBytes: 64 * 1024 * 1024,
  filesPerSecond: 20,
  bytesPerSecond: 13_000_000,
  archiveSetupSeconds: 1,
  hostReserveFraction: 0.1,
  hostReserveMinimum: 50,
  maxTreeEntries: 200_000,
  maxCacheBytes: 4 * 1024 ** 3,
  keepResults: 2,
  maxBlobBytes: null,
  maxInlineRetryAfterMs: 10_000,
  idleMs: 30_000,
  githubConcurrency: 8,
  gitlabConcurrency: 4,
  gitlabArchivePerMinute: 5,
  selfManagedArchivePerMinute: null,
  maxInflateRatio: 1000,
  archiveBytesPerFileEstimate: 16 * 1024,
  orphanBindingDays: 7,
  method: 'auto',
});

export interface ProviderContext {
  client: ClientContext;
  request: CheckedRepositoryRequest;
  /** The repository token (by reference, resolved by the engine), or null. */
  token: string | null;
  /** Ledger principal of credentialed requests ('anon' without a token). */
  principal: string;
  options: AcquisitionOptions;
  /** Engine-declared concurrency of the provider's host family. */
  concurrency: number;
}

export type FolderTree = { kind: 'tree'; oid: string } | { kind: 'missing' } | { kind: 'blob' | 'commit' };

export interface ProviderAdapter {
  readonly id: 'github' | 'gitlab';
  /** Token bucket of the archive endpoint, if any. */
  archiveBucket(p: ProviderContext): BucketSpec | null;
  resolve(p: ProviderContext): Promise<string>;
  folderTree(p: ProviderContext, commit: string): Promise<FolderTree>;
  /** Folder-relative recursive listing of `treeOid` (the caller verifies it). `previous`: the stored listing of an earlier result (incremental walk). */
  listTree(p: ProviderContext, commit: string, treeOid: string, previous: readonly TreeRow[] | null): Promise<TreeRow[]>;
  /** One blob's bytes (status 200). `fallback`: the second, by-id endpoint after a hash mismatch (GitHub). */
  openBlob(p: ProviderContext, commit: string, row: TreeRow, fallback: boolean): Promise<HttpResponse>;
  /** The archive stream of the commit: the whole repository or the subfolder (with its parents). */
  openArchive(p: ProviderContext, commit: string): Promise<{ body: Readable; scope: 'repository' | 'subfolder' }>;
  /** Archive bytes estimate when nothing was measured (may cost one request), or null. */
  archiveEstimate(p: ProviderContext, files: number): Promise<number | null>;
}

/** Status of a REST call as a documented failure (design §2.8 table); `what` names no path. */
export function restFailure(response: HttpResponse, what: string, options: { pinned: boolean; redirectFix?: string }): Error {
  const host = `https://${response.url.host}`;
  const s = response.status;
  if (s >= 300 && s < 400) return fail('SOURCE_UNAVAILABLE', `${host} redirected ${what}; redirects are never followed. ${options.redirectFix ?? 'If the repository was renamed or moved, configure its new address (this may require an explicit transfer of the source binding).'}`, { retryable: false });
  if (s === 401) return fail('SOURCE_UNAUTHORIZED', `${host} requires authentication for ${what}, or refused the token`, { retryable: false });
  if (s === 403) return fail('SOURCE_FORBIDDEN', `${host} refused ${what}`, { retryable: false });
  if (s === 404) return options.pinned ? fail('SOURCE_UNAVAILABLE', `${host} did not find ${what} of the pinned commit`, { retryable: true }) : fail('SOURCE_UNAVAILABLE', `repository not found or not accessible with this token (${host})`, { retryable: false });
  return fail('SOURCE_UNAVAILABLE', `${host} answered HTTP ${s} to ${what}`, { retryable: s >= 500 || s === 408 || s === 409 });
}

/** A JSON GET; non-200 statuses go to `onStatus` (which may return a value) or become failures. */
export async function getJson(p: ProviderContext, url: string, headers: Record<string, string>, what: string, options: { pinned: boolean; max?: number; redirectFix?: string; onStatus?: (status: number) => unknown }): Promise<{ json: unknown; response: HttpResponse }> {
  const response = await request(p.client, { url, headers, principal: headers.authorization ? p.principal : 'anon', concurrency: p.concurrency });
  if (response.status !== 200) {
    drain(response);
    const handled = options.onStatus?.(response.status);
    if (handled !== undefined) return { json: handled, response };
    throw restFailure(response, what, options);
  }
  return { json: await readJson(response, options.max ?? 16 * 1024 * 1024), response };
}

export const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Percent-encoded path segments (each segment encoded, '/' kept). */
export const encodePath = (p: string): string => p.split('/').map(encodeURIComponent).join('/');

/** The folder-relative path of a repository path under `subfolder` ('' root), or null when outside. */
export function folderRelative(subfolder: string, repoPath: string): string | null {
  if (subfolder === '') return repoPath;
  return repoPath.startsWith(`${subfolder}/`) ? repoPath.slice(subfolder.length + 1) : null;
}

export const repoPathOf = (subfolder: string, relative: string): string => (subfolder === '' ? relative : `${subfolder}/${relative}`);

/** A listing grew past the bound: never a partial tree. */
export const tooManyEntries = (max: number): Error => fail('SOURCE_LIMIT_EXCEEDED', `the folder has more than ${max} entries (acquisition maxTreeEntries); narrow the subfolder`, { retryable: false });

/** Rows of a stored listing grouped under every directory path (built once; O(entries × depth)). */
export function subtreeIndex(previous: readonly TreeRow[] | null): (path: string) => TreeRow[] {
  const index = new Map<string, TreeRow[]>();
  for (const r of previous ?? []) {
    const parts = r.path.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const dir = parts.slice(0, i).join('/');
      let list = index.get(dir);
      if (!list) index.set(dir, (list = []));
      list.push(r);
    }
  }
  return (path) => index.get(path) ?? [];
}
