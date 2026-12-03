// Acquisition orchestration and the plugin's RepositoryAccess (design §1.1,
// §2.1 acquire.ts, §2.3–§2.6; decisions GA-1…GA-5, GAC-1…GAC-7, GAQ-2/3).
//
//   resolve (ls-refs, once per session) → acquire lease → recovery
//   → A: a complete result for (commit, selection)          — 0 further requests
//   → folder tree id (missing/non-tree → SOURCE_CONFIG_INVALID)
//   → B: a complete result for (tree, selection)            — re-recorded under the commit
//   → listing (cached per tree id, else listed — incremental walk from the
//     previous listing — and verified by recomputed tree ids)
//   → selection (include filter, regular blobs, per-blob cap) → wanted (not stored)
//   → plan (budgets, before any download) → per-file, or archive + repair
//   → every stored byte verified against its blob id → result published
//     atomically → read lease → GC → frozen pin and entries.
//
// Integrity (§2.6): every readable byte hashes to a blob id listed in a tree
// whose recomputed id is the pinned folder tree; every read re-hashes. NOT
// proven: that this tree is the subfolder of the commit — that link comes
// from the forge's JSON (GAQ-3: deferred; reported once per binding as
// ACQUISITION_UNVERIFIED_LINK, info).
import { Buffer } from 'node:buffer';

import type { FetchBudget, NetworkPolicy } from '../approved-fetch.js';
import type { RepositoryAccess, RepositoryEntry, RepositoryPin } from '../plugin-api.js';
import type { SecretSet } from '../secrets.js';
import { AcquisitionCache, type CacheResult, type Lease, acquisitionRoot, bindingKey, sweepBindings } from './cache.js';
import { type AcquisitionTestSeam, type ClientContext, type HttpResponse, DEFAULT_IDLE_MS, DEFAULT_MAX_INLINE_RETRY_AFTER_MS } from './client.js';
import { AcquisitionError, asAcquisitionError, cancelled, fail } from './errors.js';
import { type TreeRow, gitOrder, verifyListing } from './githash.js';
import { github } from './github.js';
import { gitlab } from './gitlab.js';
import { gunzipStrict } from './inflate.js';
import { type HostLedger, hostFamily } from './ledger.js';
import { plan } from './plan.js';
import { type AcquisitionOptions, DEFAULT_ACQUISITION_OPTIONS, type ProviderAdapter, type ProviderContext, folderRelative } from './provider.js';
import { type CheckedRepositoryRequest, selectedBy } from './request.js';
import { DEFAULT_TAR_LIMITS, parseTar } from './tar.js';

export interface AcquisitionReport {
  provider: 'github' | 'gitlab';
  commit: string | null;
  treeOid: string | null;
  /** How the pinned result was obtained. */
  method: 'cache-commit' | 'cache-tree' | 'none' | 'per-file' | 'archive' | null;
  entries: number;
  readable: number;
  /** Blobs downloaded and stored by this session (archive + repair or per-file). */
  downloaded: number;
  /** Archive entries that did not match the listing (export-subst, filters, parser differences) + listed blobs absent from it. */
  repaired: number;
  /** HTTP requests of the acquisition in this session. */
  requests: number;
  notes: Array<{ code: string; severity: 'info' | 'warning'; message: string }>;
}

export interface AcquisitionSessionInit {
  /** The site's state directory; null in a connection check (pin() is then unavailable). */
  stateDir: string | null;
  sourceId: string;
  request: CheckedRepositoryRequest;
  token: string | null;
  secrets: SecretSet;
  ledger: HostLedger;
  budget: FetchBudget;
  limits: { maxRequests: number; maxPageBytes: number; maxMediaBytes: number; maxDiskBytes?: number | undefined };
  policy: NetworkPolicy;
  httpsPorts: readonly number[];
  options?: Partial<AcquisitionOptions> | undefined;
  seam?: AcquisitionTestSeam | undefined;
  /** Engine log lines (redacted by the caller). */
  log?: (level: 'info' | 'warn', message: string) => void;
  now?: () => number;
}

type Pinned = { pin: RepositoryPin; entries: readonly RepositoryEntry[]; byPath: Map<string, { entry: RepositoryEntry; selected: boolean; capped: boolean }> };

const ADAPTERS: Readonly<Record<'github' | 'gitlab', ProviderAdapter>> = { github, gitlab };
const isRegular = (r: TreeRow): boolean => r.type === 'blob' && (r.mode === '100644' || r.mode === '100755' || r.mode === '100664');

export class AcquisitionSession {
  readonly #init: AcquisitionSessionInit;
  readonly #options: AcquisitionOptions;
  readonly #adapter: ProviderAdapter;
  readonly #principal: string;
  readonly #requests = { n: 0 };
  #resolved: Promise<string> | null = null;
  #pinned: Promise<Pinned> | null = null;
  #done: Pinned | null = null;
  #cache: AcquisitionCache | null = null;
  #readLease: Lease | null = null;
  #closed = false;
  readonly report: AcquisitionReport;

  constructor(init: AcquisitionSessionInit) {
    this.#init = init;
    this.#options = { ...DEFAULT_ACQUISITION_OPTIONS, ...init.options };
    this.#adapter = ADAPTERS[init.request.provider];
    this.#principal = init.token ? init.ledger.principal([init.token]) : 'anon';
    this.report = { provider: init.request.provider, commit: null, treeOid: null, method: null, entries: 0, readable: 0, downloaded: 0, repaired: 0, requests: 0, notes: [] };
    if (init.token) {
      // The token and every derived form are secrets before the first request (design §2.8).
      const t = init.token;
      const users = [init.request.auth?.username ?? null, 'x-access-token', 'oauth2'].filter((u): u is string => u !== null);
      init.secrets.addEngineSecret(t, `Bearer ${t}`, ...users.flatMap((u) => [Buffer.from(`${u}:${t}`).toString('base64'), `Basic ${Buffer.from(`${u}:${t}`).toString('base64')}`]));
    }
  }

  get #cap(): number {
    return this.#options.maxBlobBytes ?? Math.max(this.#init.limits.maxPageBytes, this.#init.limits.maxMediaBytes);
  }

  get #selectionKey(): string {
    return JSON.stringify({ extensions: this.#init.request.include.extensions, hidden: this.#init.request.include.hidden, cap: this.#cap });
  }

  #note(code: string, severity: 'info' | 'warning', message: string): void {
    this.report.notes.push({ code, severity, message });
    this.#init.log?.(severity === 'info' ? 'info' : 'warn', `${code}: ${message}`);
  }

  #provider(op: { signal: AbortSignal; deadline: number }, signal: AbortSignal = op.signal): ProviderContext {
    const client: ClientContext = {
      signal,
      deadline: op.deadline,
      budget: this.#init.budget,
      maxRequests: this.#init.limits.maxRequests,
      policy: this.#init.policy,
      httpsPorts: this.#init.httpsPorts,
      secrets: this.#init.secrets,
      ledger: this.#init.ledger,
      idleMs: this.#options.idleMs ?? DEFAULT_IDLE_MS,
      maxInlineRetryAfterMs: this.#options.maxInlineRetryAfterMs ?? DEFAULT_MAX_INLINE_RETRY_AFTER_MS,
      seam: this.#init.seam,
      counter: this.#requests,
    };
    return { client, request: this.#init.request, token: this.#init.token, principal: this.#principal, options: this.#options, concurrency: this.#init.request.provider === 'github' ? this.#options.githubConcurrency : this.#options.gitlabConcurrency };
  }

  #track<T>(work: Promise<T>): Promise<T> {
    return work.finally(() => {
      this.report.requests = this.#requests.n;
    });
  }

  /** The RepositoryAccess of one operation (a new frozen object, bound to its signal and deadline). */
  access(op: { signal: AbortSignal; deadline: number }): RepositoryAccess {
    const guard = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
      if (this.#closed) throw fail('SOURCE_UNSUPPORTED', 'the repository access of a finished session was used', { retryable: false });
      try {
        return await this.#track(run());
      } catch (error) {
        // An engine bug or a library error never escapes raw: a typed failure, and a log line naming only its class.
        if (!(error instanceof AcquisitionError) && !op.signal.aborted) this.#init.log?.('warn', `acquisition: internal error (${error instanceof Error ? error.name : typeof error}) while ${what}`);
        throw asAcquisitionError(error, what, op.signal);
      }
    };
    return Object.freeze({
      resolve: () => guard('resolving the branch', async () => Object.freeze({ commit: await this.#resolve(op) })),
      pin: () => guard('acquiring the repository', async () => (await this.#pin(op)).pin),
      entries: () =>
        guard('listing the pinned tree', async () => {
          if (!this.#done) throw fail('SOURCE_INVALID_OUTPUT', 'entries() before pin(): call pin() first', { retryable: false });
          return this.#done.entries;
        }),
      read: (path: string, maxBytes: number) => guard('reading a file', async () => this.#read(path, maxBytes)),
    });
  }

  #resolve(op: { signal: AbortSignal; deadline: number }): Promise<string> {
    // One commit per session (GAC-6): the first resolution is kept; a failure may be retried.
    if (!this.#resolved) {
      this.#resolved = this.#adapter.resolve(this.#provider(op)).then(
        (commit) => {
          this.report.commit = commit;
          return commit;
        },
        (error: unknown) => {
          this.#resolved = null;
          throw error;
        },
      );
    }
    return this.#resolved;
  }

  #pin(op: { signal: AbortSignal; deadline: number }): Promise<Pinned> {
    if (!this.#pinned) {
      this.#pinned = this.#acquire(op).then(
        (done) => {
          this.#done = done;
          return done;
        },
        (error: unknown) => {
          this.#pinned = null;
          throw error;
        },
      );
    }
    return this.#pinned;
  }

  #openCache(): AcquisitionCache {
    if (this.#init.stateDir === null) throw fail('SOURCE_UNSUPPORTED', 'pin() is not available in a connection check (use resolve())', { retryable: false });
    this.#cache ??= AcquisitionCache.open({ root: acquisitionRoot(this.#init.stateDir, this.#init.sourceId), binding: { provider: this.#init.request.provider, repository: this.#init.request.repository, subfolder: this.#init.request.subfolder }, maxCacheBytes: this.#options.maxCacheBytes, keepResults: this.#options.keepResults, ...(this.#init.now ? { now: this.#init.now } : {}) });
    return this.#cache;
  }

  // Selected regular blobs that may be stored (within the cap, not known oversize).
  #candidates(rows: readonly TreeRow[], cache: AcquisitionCache): TreeRow[] {
    const cap = this.#cap;
    return rows.filter((r) => isRegular(r) && selectedBy(this.#init.request.include, r.path) && !(r.size !== null && r.size > cap) && !((cache.oversize(r.oid) ?? 0) > cap));
  }

  async #acquire(op: { signal: AbortSignal; deadline: number }): Promise<Pinned> {
    const commit = await this.#resolve(op);
    const cache = this.#openCache();
    const p = this.#provider(op);
    const lease = await cache.takeAcquireLease(op.deadline, op.signal);
    let result: CacheResult;
    let rows: TreeRow[];
    try {
      cache.recover();
      const selection = this.#selectionKey;
      const reuse = (r: CacheResult | null): TreeRow[] | null => {
        if (!r) return null;
        const listed = cache.listingRows(r.listingId);
        return cache.complete(this.#candidates(listed, cache).map((x) => x.oid)) ? listed : null;
      };
      // A: unchanged commit — no further request.
      const byCommit = cache.findResult({ commit, selection });
      const reusedRows = reuse(byCommit);
      if (byCommit && reusedRows) {
        result = byCommit;
        rows = reusedRows;
        cache.makeCurrent(result.id);
        this.report.method = 'cache-commit';
      } else {
        const folder = await this.#adapter.folderTree(p, commit);
        if (folder.kind === 'missing') throw fail('SOURCE_CONFIG_INVALID', `the configured subfolder does not exist at commit ${commit}`, { retryable: false });
        if (folder.kind !== 'tree') throw fail('SOURCE_CONFIG_INVALID', `the configured subfolder is not a folder at commit ${commit} (it is a ${folder.kind === 'commit' ? 'submodule' : 'file'})`, { retryable: false });
        // B: unchanged folder tree — the result is re-recorded under the new commit (no object copy).
        const byTree = cache.findResult({ treeOid: folder.oid, selection });
        const treeRows = reuse(byTree);
        if (byTree && treeRows) {
          rows = treeRows;
          result = cache.publishResult({ commit, treeOid: folder.oid, listingId: byTree.listingId, selection, readable: this.#candidates(rows, cache).map((r) => r.oid) });
          this.report.method = 'cache-tree';
        } else {
          let listingId = cache.findListing(folder.oid);
          if (listingId !== null) rows = cache.listingRows(listingId);
          else {
            const current = cache.current();
            const previous = current ? cache.listingRows(current.listingId) : null;
            const listed = await this.#adapter.listTree(p, commit, folder.oid, previous);
            const why = verifyListing(listed, folder.oid);
            if (why !== null) throw fail('SOURCE_UNAVAILABLE', `the tree listing could not be verified: ${why}. Nothing was selected and the cache is unchanged (names that are not UTF-8 cannot be carried by the forge's JSON)`, { retryable: true });
            rows = [...listed].sort(gitOrder);
            listingId = cache.saveListing(folder.oid, rows);
          }
          await this.#download(p, commit, rows, cache, lease);
          const readable = this.#candidates(rows, cache);
          const missing = readable.filter((r) => !cache.hasObject(r.oid));
          if (missing.length > 0) throw fail('SOURCE_UNAVAILABLE', `${missing.length} selected file(s) could not be stored; nothing was selected`, { retryable: true });
          result = cache.publishResult({ commit, treeOid: folder.oid, listingId, selection, readable: readable.map((r) => r.oid) });
        }
      }
      // The read lease first: GC (here or in another process) never removes the result being pinned.
      this.#readLease = cache.takeReadLease(result.id, op.deadline);
      const gc = await cache.gc();
      if (gc.overLimit) this.#note('ACQUISITION_CACHE_OVER_LIMIT', 'warning', `the retained acquisition cache of this source binding (${gc.bytes} bytes) exceeds its bound of ${this.#options.maxCacheBytes} bytes; nothing in use was deleted. Raise acquisition.maxCacheBytes or narrow include/subfolder.`);
      try {
        sweepBindings(acquisitionRoot(this.#init.stateDir as string, this.#init.sourceId), bindingKey(cache.binding), true, this.#options.orphanBindingDays);
      } catch {
        // best effort
      }
      if (cache.flag('unverified-link') === null) {
        cache.flag('unverified-link', '1');
        this.#note('ACQUISITION_UNVERIFIED_LINK', 'info', 'the link from the pinned commit to the folder tree comes from the forge API (trusted like TLS); file bytes and the listing are verified by their Git ids');
      }
    } finally {
      cache.release(lease);
    }
    return this.#materialize(result, rows, cache);
  }

  #materialize(result: CacheResult, rows: readonly TreeRow[], cache: AcquisitionCache): Pinned {
    const cap = this.#cap;
    const readable = new Set(this.#candidates(rows, cache).map((r) => r.path));
    const byPath = new Map<string, { entry: RepositoryEntry; selected: boolean; capped: boolean }>();
    const entries = rows.map((r) => {
      const info = r.type === 'blob' ? cache.objectInfo(r.oid) : null;
      const oversize = r.type === 'blob' ? cache.oversize(r.oid) : null;
      const isReadable = readable.has(r.path) && info !== null;
      const entry: RepositoryEntry = Object.freeze({
        path: r.path,
        rawPathBase64: null,
        type: r.type,
        mode: r.type === 'tree' ? '040000' : r.mode,
        oid: r.oid,
        size: r.type !== 'blob' ? null : (r.size ?? info?.size ?? (oversize !== null && oversize > cap ? oversize : null)),
        readable: isReadable,
        lfsPointer: isReadable && info ? info.lfs : null,
      });
      byPath.set(r.path, { entry, selected: selectedBy(this.#init.request.include, r.path), capped: (r.size !== null && r.size > cap) || (oversize ?? 0) > cap });
      return entry;
    });
    this.report.commit = result.commit;
    this.report.treeOid = result.treeOid;
    this.report.entries = entries.length;
    this.report.readable = readable.size;
    const pin: RepositoryPin = Object.freeze({ commit: result.commit, treeOid: result.treeOid, provider: this.#init.request.provider });
    return { pin, entries: Object.freeze(entries), byPath };
  }

  // ---------------------------------------------------------------- downloads

  async #download(p: ProviderContext, commit: string, rows: readonly TreeRow[], cache: AcquisitionCache, lease: Lease): Promise<void> {
    const seen = new Set<string>();
    const wanted = this.#candidates(rows, cache).filter((r) => !cache.hasObject(r.oid) && !seen.has(r.oid) && (seen.add(r.oid), true));
    const known = wanted.every((r) => r.size !== null);
    const bytes = known ? wanted.reduce((n, r) => n + (r.size as number), 0) : null;
    const o = this.#options;
    let archiveBytes: number | null = null;
    const measured = Number(cache.flag('archive-bytes') ?? NaN);
    if (Number.isFinite(measured)) archiveBytes = measured;
    else if (this.#adapter.id === 'gitlab') archiveBytes = rows.filter(isRegular).length * o.archiveBytesPerFileEstimate;
    else {
      // GitHub: the archive is the whole repository; estimate it (one request) whenever per-file is not
      // clearly the choice — beyond its thresholds, or not fitting the job's budgets, or archive forced.
      const jobBytes = (this.#init.budget.maxDownloadBytes ?? Number.POSITIVE_INFINITY) - (this.#init.budget.downloaded ?? 0);
      const jobRequests = this.#init.limits.maxRequests - this.#init.budget.requests;
      if (wanted.length > 0 && (wanted.length > o.perFileMaxFiles || (bytes ?? 0) > o.perFileMaxBytes || (bytes ?? 0) > jobBytes || wanted.length > jobRequests || o.method === 'archive')) archiveBytes = await this.#adapter.archiveEstimate(p, wanted.length);
    }
    const apiFamily = hostFamily(this.#init.request.provider === 'github' ? 'api.github.com' : this.#init.request.host, this.#init.request.port);
    const bucket = this.#adapter.archiveBucket(p);
    const budget = this.#init.budget;
    const decision = plan({
      files: wanted.length,
      bytes,
      archiveBytes,
      archiveRequests: this.#adapter.id === 'github' && p.token ? 2 : 1,
      hostRemaining: this.#init.ledger.remaining(apiFamily, p.token ? this.#principal : 'anon'),
      jobRequests: this.#init.limits.maxRequests - budget.requests,
      jobBytes: (budget.maxDownloadBytes ?? Number.POSITIVE_INFINITY) - (budget.downloaded ?? 0),
      archiveToken: bucket === null || this.#init.ledger.tokens(apiFamily, bucket) >= 1,
      now: Date.now(),
      options: o,
    });
    this.#init.log?.('info', `acquisition plan: ${JSON.stringify({ decision: 'method' in decision ? decision.method : `refused (${decision.refuse})`, files: wanted.length, bytes, archiveBytes, jobRequests: this.#init.limits.maxRequests - budget.requests })}`);
    if ('refuse' in decision) {
      if (decision.refuse === 'host') throw fail('SOURCE_RATE_LIMITED', decision.message, { retryAfterMs: decision.retryAfterMs });
      throw fail('SOURCE_LIMIT_EXCEEDED', decision.message, { retryable: false });
    }
    this.report.method = decision.method;
    const counter = { bytes: 0, max: this.#init.limits.maxDiskBytes ?? Number.POSITIVE_INFINITY };
    if (decision.method === 'none') return;
    if (decision.method === 'per-file') {
      await this.#perFile(p, commit, wanted, cache, lease, counter);
      return;
    }
    const stored = await this.#archive(p, commit, wanted, cache, lease, counter);
    const repair = wanted.filter((r) => !stored.has(r.oid) && !cache.hasObject(r.oid) && !((cache.oversize(r.oid) ?? 0) > this.#cap));
    if (repair.length > 0) {
      this.report.repaired = repair.length;
      this.#note('ACQUISITION_TREE_MISMATCH', 'info', `${repair.length} file(s) of the archive differ from the Git tree or are absent from it (export attributes, filters); they were downloaded by blob id`);
      await this.#perFile(p, commit, repair, cache, lease, counter);
    }
  }

  async #perFile(p0: ProviderContext, commit: string, rows: readonly TreeRow[], cache: AcquisitionCache, lease: Lease, counter: { bytes: number; max: number }): Promise<void> {
    // The first failure stops the other workers.
    const phase = new AbortController();
    const signal = AbortSignal.any([p0.client.signal, phase.signal]);
    const p = { ...p0, client: { ...p0.client, signal } };
    const cap = this.#cap;
    let next = 0;
    let firstError: unknown = null;
    const one = async (row: TreeRow): Promise<void> => {
      for (const fallback of this.#adapter.id === 'github' ? [false, true] : [false]) {
        const response: HttpResponse = await this.#adapter.openBlob(p, commit, row, fallback);
        const declared = Number(response.headers['content-length']);
        if (row.size === null && Number.isFinite(declared) && declared > cap) {
          response.body.destroy();
          cache.markOversize(row.oid, declared);
          return;
        }
        const temp = cache.tempObject(lease, row.size, counter, Number.POSITIVE_INFINITY);
        let written = 0;
        try {
          for await (const chunk of response.body as AsyncIterable<Buffer>) {
            if (row.size === null && written + chunk.byteLength > cap) {
              temp.abort();
              response.body.destroy();
              cache.markOversize(row.oid, written + chunk.byteLength);
              return;
            }
            written += chunk.byteLength;
            temp.write(chunk);
          }
        } catch (error) {
          temp.abort();
          response.body.destroy();
          // Bytes beyond the listed size are a mismatch like any other: the next endpoint, if any.
          if (error instanceof AcquisitionError && /larger than listed/.test(error.message)) continue;
          throw error;
        }
        if (await temp.finish(row.oid)) {
          this.report.downloaded += 1;
          return;
        }
      }
      throw fail('SOURCE_UNAVAILABLE', 'a downloaded file does not hash to its Git blob id (also by id); nothing was selected', { retryable: true });
    };
    const worker = async (): Promise<void> => {
      while (next < rows.length && firstError === null) {
        const row = rows[next] as TreeRow;
        next += 1;
        try {
          await one(row);
        } catch (error) {
          if (firstError === null) {
            firstError = error;
            phase.abort();
          }
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(p.concurrency, Math.max(1, rows.length)) }, worker));
    if (firstError !== null) {
      if (p0.client.signal.aborted) throw cancelled();
      throw firstError;
    }
  }

  async #archive(p: ProviderContext, commit: string, wanted: readonly TreeRow[], cache: AcquisitionCache, lease: Lease, counter: { bytes: number; max: number }): Promise<Set<string>> {
    const sub = this.#init.request.subfolder;
    const cap = this.#cap;
    const byPath = new Map(wanted.map((r) => [r.path, r]));
    const stored = new Set<string>();
    let mismatched = 0;
    let top: string | null = null;
    const { body } = await this.#adapter.openArchive(p, commit);
    const stats = { compressed: 0, inflated: 0 };
    const inflated = gunzipStrict(body, { maxInflatedBytes: Math.min(4 * 1024 ** 3, Math.max(counter.max, 64 * 1024 * 1024)), maxRatio: this.#options.maxInflateRatio }, p.client.signal, stats);
    try {
      await parseTar(
        inflated,
        {
          onGlobal: (pax) => {
            if (pax.comment !== undefined && pax.comment !== commit) throw fail('SOURCE_UNAVAILABLE', 'the archive is not of the pinned commit', { retryable: true });
          },
          trackDuplicate: (path) => top !== null && path.startsWith(sub ? `${top}/${sub}/` : `${top}/`),
          onEntry: (h) => {
            const slash = h.path.indexOf('/');
            const first = slash === -1 ? h.path : h.path.slice(0, slash);
            top ??= first;
            if (first !== top) throw fail('SOURCE_UNAVAILABLE', 'archive refused: more than one top-level directory', { retryable: false });
            if (slash === -1 || h.kind !== 'file') return null; // directories, links: never materialised (the listing decides)
            const rel = folderRelative(sub, h.path.slice(slash + 1));
            if (rel === null || rel === '') return null;
            const row = byPath.get(rel);
            if (!row || stored.has(row.oid) || cache.hasObject(row.oid)) return null;
            if (row.size !== null && h.size !== row.size) {
              mismatched += 1;
              return null;
            }
            // An archive entry larger than the cap is not stored; the size in a tar header is not trusted
            // (export-subst, filters) and is never persisted: the blob is repaired, and measured, by id.
            if (h.size > cap) return null;
            const temp = cache.tempObject(lease, h.size, counter, cap);
            return {
              write: (chunk) => temp.write(chunk),
              end: async () => {
                if (await temp.finish(row.oid)) {
                  stored.add(row.oid);
                  this.report.downloaded += 1;
                } else mismatched += 1;
              },
              abort: () => temp.abort(),
            };
          },
        },
        { ...DEFAULT_TAR_LIMITS, maxEntries: Math.max(DEFAULT_TAR_LIMITS.maxEntries, this.#options.maxTreeEntries) },
        p.client.signal,
      );
    } finally {
      // The socket (and its ledger slot) never outlives the parse.
      body.destroy();
    }
    cache.flag('archive-bytes', String(stats.compressed));
    this.#init.log?.('info', `acquisition archive: ${JSON.stringify({ compressed: stats.compressed, inflated: stats.inflated, stored: stored.size, mismatched })}`);
    return stored;
  }

  // ---------------------------------------------------------------- reads

  async #read(path: string, maxBytes: number): Promise<Uint8Array> {
    if (!this.#done) throw fail('SOURCE_INVALID_OUTPUT', 'read() before pin(): call pin() first', { retryable: false });
    if (typeof path !== 'string') throw fail('SOURCE_ITEM_MISSING', 'read(): the path is not in the pinned tree', { retryable: false });
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw fail('SOURCE_INVALID_OUTPUT', 'read(): maxBytes must be a non-negative integer', { retryable: false });
    const hit = this.#done.byPath.get(path); // byte-exact: no normalization, case kept
    if (!hit) throw fail('SOURCE_ITEM_MISSING', 'read(): the path is not in the pinned tree', { retryable: false });
    const e = hit.entry;
    if (e.type !== 'blob' || e.mode === '120000') throw fail('SOURCE_UNSUPPORTED', `read(): not a regular file (${e.type === 'tree' ? 'a directory' : e.type === 'commit' ? 'a submodule' : 'a symbolic link'})`, { retryable: false });
    if (!hit.selected) throw fail('SOURCE_UNSUPPORTED', "read(): the file is excluded by this session's include filter (it was not downloaded)", { retryable: false });
    if (hit.capped) throw fail('SOURCE_LIMIT_EXCEEDED', `read(): the file is larger than the engine's per-file cap of ${this.#cap} bytes`, { retryable: false });
    if (!e.readable) throw fail('SOURCE_UNAVAILABLE', 'read(): the file is not stored', { retryable: true });
    if (e.size !== null && e.size > maxBytes) throw fail('SOURCE_LIMIT_EXCEEDED', `read(): the file has ${e.size} bytes (limit ${maxBytes})`, { retryable: false });
    const bytes = await (this.#cache as AcquisitionCache).readObject(e.oid);
    if (bytes.byteLength > maxBytes) throw fail('SOURCE_LIMIT_EXCEEDED', `read(): the file has ${bytes.byteLength} bytes (limit ${maxBytes})`, { retryable: false });
    return bytes;
  }

  /** Ends the session: the read lease is released, a bounded GC runs when the binding is free, the cache is closed. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const cache = this.#cache;
    if (!cache) return;
    try {
      if (this.#readLease) cache.release(this.#readLease);
      const lease = await cache.takeAcquireLease(Date.now() + 50, new AbortController().signal).catch(() => null);
      if (lease) {
        try {
          await cache.gc();
        } finally {
          cache.release(lease);
        }
      }
    } catch {
      // cleanup is best effort; leases expire on their own
    } finally {
      cache.close();
    }
  }
}
