// Source sync jobs.
//
//   accept   (state lease)  identity tables, bound-source checks, published
//                           pages recorded, sequence + `running` attempt row
//   acquire  (no lease)     create → beginScan → listItems until complete →
//                           bind page IDs (pure, from the accepted state) →
//                           readPage → readMedia → materialize → the existing
//                           page pipeline → manifest in a private tmp dir
//   select   (state lease)  identities re-checked against the current state,
//                           upstream binding, path conflicts, CAS
//                           preconditions → new bindings committed → snapshot
//                           renamed into snapshots/ → selected.json replaced
//                           → attempt row finished
//
// Preview, publish and rollback are never blocked by a running network job:
// the lease is held only for the two short steps. Only a complete and valid
// snapshot is selectable: discovery complete, every item ready,
// every media reference materialized, no error diagnostic (content errors
// included), no ownership, path or identity conflict. Anything else is a
// rejected/failed/cancelled attempt, recorded with redacted diagnostics,
// while the previous selection stays. Missing is reported, never treated as
// a deletion. Sync never changes preview/live refs, buckets or branch
// selections; plugins never see the publisher, the store or the state DB.
import { randomBytes } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

import { MAX_FILE_BYTES } from '@foliwake/release-formats/constants';
import type { LiveCompilation } from './engine-render.js';
import type { Env } from '@foliwake/release-formats/brand';
import type { CredentialProvider } from '../credentials/provider.js';
import type { Digest } from '../shared/canonical.js';
import { phase } from '../observability/timings.js';
import type { NetworkPolicy } from './approved-fetch.js';
import type { HostLedger } from './acquisition/ledger.js';
import type { AcquisitionReport } from './acquisition/acquire.js';
import type { AcquisitionTestSeam } from './acquisition/client.js';
import type { AcquisitionOptions } from './acquisition/provider.js';
import { SecretSet, createRedactor, stripUrlPaths } from './secrets.js';
import { SourceError, resolvePluginSource } from './config.js';
import {
  type IdentityState,
  type PublishedPagesReader,
  boundSourceProblems,
  ensureIdentityTables,
  readIdentityState,
  needsLedger,
  verifyIdentity,
} from './identity.js';
import type {
  OperationContext,
  RedactingLogger,
  ScanHandle,
  SourceDiagnostic,
} from './plugin-api.js';
import type { DatabaseSync } from 'node:sqlite';
import type { PluginRegistry } from './registry.js';
import {
  type ScopeReport,
  type ScopeRequest,
  accessPrincipal,
  evidenceMap,
} from './scoped.js';
import {
  type SnapshotId,
  type SnapshotItem,
  type SourceSite,
  findSource,
  isWorkingFolder,
  readPublishedPages,
  readSelection,
  removeStaleTemps,
  sourceDir,
  withStateLease,
} from './snapshots.js';
import { type AttemptStatus, beginAttempt, failedItemsOf, finishAttempt, runningAttempts } from './attempts.js';
import { skippedSync } from './sync-skipped.js';
import { planScope } from './scope-plan.js';
import { credentialsOf, providerOf } from './source-credentials.js';
import { BUSY, acceptInTurn, sourceBusy } from './sync-wait.js';
import { type JobContext, type SiteHostsOption, diag, fetchLedger, policyOf } from './sync-job.js';
import { errorText } from './plugin-failure.js';
import { type Complete, type Incomplete, acquire } from './acquire.js';
import { selectAcquired, stored } from './sync-select.js';

export { createApprovedFetch, isPublicAddress, MAX_REQUEST_BODY_BYTES } from './approved-fetch.js';
export type { FetchBudget, NetworkPolicy } from './approved-fetch.js';
export { type JobContext, diag, endSession, fetchLedger, openSession, operate, policyOf } from './sync-job.js';
export { PLUGIN_EXCEPTION_CODES, errorCodeOf, pluginFailure } from './plugin-failure.js';

export type Limits = OperationContext['limits'];

export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  maxItems: 5000,
  maxPageBytes: MAX_FILE_BYTES,
  maxMediaBytes: 20 * 1024 * 1024,
  maxRequests: 50_000,
});
export const DEFAULT_SYNC_TIMEOUT_MS = 10 * 60 * 1000;
/** Total bytes of one snapshot (documents and media). */
export const DEFAULT_MAX_SNAPSHOT_BYTES = 1024 * 1024 * 1024;
export { DEFAULT_CANCEL_GRACE_MS } from './sync-job.js';
export { DEFAULT_MIN_FREE_BYTES } from './disk.js';
const MAX_STORED_DIAGNOSTICS = 1000;

export interface SyncHooks {
  /** After the job got its sequence number (tests: interleavings). */
  afterAccept?(job: { source: string; sequence: number; configDigest: Digest }): unknown;
  /** After the snapshot is complete, before the selection step takes the lease. */
  beforeSelect?(job: { source: string; sequence: number; snapshot: SnapshotId }): unknown;
  /** After new bindings are committed, before selected.json is replaced (tests: crash there). */
  afterBindings?(job: { source: string; sequence: number; snapshot: SnapshotId }): unknown;
}

export interface SyncOptions extends SiteHostsOption {
  registry: PluginRegistry;
  /** Environment the credential references are read from. */
  env?: Env;
  /** Resolves the credential references; default: the resolver of `env` (src/credentials/provider.ts). */
  credentials?: CredentialProvider;
  now?: () => Date;
  limits?: Partial<Limits>;
  maxSnapshotBytes?: number;
  timeoutMs?: number;
  /** Cancels the job (SOURCE_CANCELLED). */
  signal?: AbortSignal;
  /**
   * The source's configuration digest as it is now, read again right before
   * selection (the CLI re-reads the configuration file). Default: unchanged.
   */
  currentConfigDigest?: (sourceId: string) => Promise<Digest | null>;
  /** Reads the site's published releases from the store (null: unreadable); needed outside the single-folder layout. */
  publishedPages?: PublishedPagesReader;
  /**
   * The site block definitions `blocks-v2` pages are checked against: those of the live
   * code release, which preview and publication compile them with. Read once per job, outside the
   * state lease. Absent: such a page is BLOCKS_PACK_MISSING (and the snapshot is not selected).
   */
  siteBlocks?: () => Promise<LiveCompilation | undefined>;
  hooks?: SyncHooks;
  /** Receives plugin log lines, already redacted. */
  log?: (level: 'info' | 'warn', message: string) => void;
  /** Destination policy override (tests); default: the source's own operator allowlist (`operator.allowPrivateHosts`). */
  network?: NetworkPolicy;
  /** Wait for an aborted plugin operation before cleanup (default 10 s). */
  cancelGraceMs?: number;
  /** Free-space floor (default: FOLIWAKE_SOURCE_MIN_FREE_BYTES, else 1 GiB). */
  minFreeBytes?: number;
  /**
   * TEST-ONLY seam (never set by the CLI, settings or runtime configuration):
   * `resolve` replaces name resolution inside the source's OWN policy (its
   * operator allowlist still applies).
   */
  testSeams?: {
    resolve?: NetworkPolicy['resolve'];
    /**
     * TEST-ONLY (Git acquisition, design §5.2): connects the fixed provider
     * hosts to a loopback emulator and trusts its CA. Never set by the CLI,
     * settings or runtime configuration.
     */
    acquisition?: AcquisitionTestSeam;
    /** TEST-ONLY: further plugin IDs the scoped update accepts (fixture connectors shaped like plugins/drupal). */
    scopedPlugins?: readonly string[];
  };
  /**
   * Engine knobs of the Git acquisition (provisional; how operators set them
   * is an open choice, see the step-2 handoff). Default: the built-in values.
   */
  acquisition?: Partial<AcquisitionOptions>;
  /**
   * The shared host rate ledger (GA-8, GAQ-4): default the per-user ledger
   * (see acquisition/ledger.ts defaultLedgerDir). Every op.fetch attempt and
   * every acquisition request of the job goes through it.
   */
  hostLedger?: HostLedger;
  /**
   * Scoped update (W5): the same complete discovery as a full sync, but only
   * these items (plus new ones, items whose listed revision moved, and
   * retained pages linking to a changed path) are read; every other listed
   * item is retained byte for byte from the selected snapshot and the
   * selection is a compare-and-set on that baseline. Ineligible (no
   * baseline, incompatible or unrecorded baseline, unsupported plugin): the
   * job reads every item, as a full sync, and reports why (`scope.fallback`).
   */
  scope?: ScopeRequest;
  /**
   * Wait while another sync of the same source runs (any process; checked under the state lease,
   * at most `timeoutMs`), then sync. The CLI and the admin set it: two syncs of one source never
   * overlap there. Default false (the engine's own concurrency rules still hold: CAS selection).
   */
  waitForRunning?: boolean;
  /** Core's operation link (src/core/operations): in the transaction that begins the attempt; a throw refuses the sync. */
  linkAttempt?: (db: DatabaseSync, source: string, sequence: number) => void;
  /**
   * Core's boundary (src/core/operations), under the state lease before a selection writes anything:
   * from `ok` on the sync cannot be cancelled; `cancelled` or `claim-lost`, and nothing is selected.
   */
  beforeSelection?: (db: DatabaseSync) => 'ok' | 'cancelled' | 'claim-lost';
  /** Progress while items are read: `done` of the `total` items this sync reads (kept items do not count). */
  onProgress?: (progress: { phase: 'reading'; done: number; total: number }) => void;
  /**
   * Incremental sync (default true; scope-plan.ts): without a `scope`, items whose content
   * fingerprint is unchanged since the selected snapshot are kept from it instead of read.
   * false: every item is read (`foliwake source sync --full`); the report says so (INCREMENTAL_OFF).
   */
  incremental?: boolean;
  /**
   * DISABLED (scoped sync): accepted and ignored; every media
   * reference of a read page is downloaded (counter media.evidence-ignored).
   * It was: caller-attested current byte digests by snapshot path, used to keep
   * the selected snapshot's bytes instead of downloading them. Not safe while
   * the caller's post-sync proof can fail after the selection.
   */
  mediaEvidence?: ReadonlyArray<{ path: string; sha256: string }>;
}

export type SyncStatus = Exclude<AttemptStatus, 'running'> | 'skipped';

/** Result of one source's sync job (`foliwake source sync --json`). */
export interface SyncResult {
  site: string;
  source: string;
  plugin: string;
  /** working-folder: preview/publish read the folder at command start; this snapshot validates it. */
  mode: 'working-folder' | 'snapshot';
  status: SyncStatus;
  /** True when this job's snapshot is (or stays) the selected one. */
  accepted: boolean;
  /** Why it was rejected, failed, cancelled, not selected or skipped. */
  code: string | null;
  message: string;
  /** The attempt's sequence number (null when no job was accepted). */
  attempt: number | null;
  /** This job's complete snapshot (selected/unchanged), else null. */
  snapshot: SnapshotId | null;
  /** The source's selection after the job (unchanged by a failed one). */
  selected: { snapshot: SnapshotId; sequence: number; selected_at: string } | null;
  config_digest: Digest;
  consistency: ScanHandle['consistency'] | null;
  revision: string | null;
  binding: string | null;
  items: SnapshotItem[];
  diagnostics: SourceDiagnostic[];
  /**
   * For a job that failed because of a rate limit (SOURCE_RATE_LIMITED from a
   * plugin exception, a page or media error, or the acquisition): when the
   * host may be asked again (ms), as reported; else null (GAQ-14).
   */
  retryAfterMs?: number | null;
  /** DRAFT: what the engine's Git acquisition did in this job (method, commit, tree, counts, notes). */
  acquisition?: AcquisitionReport;
  /** Only when a scope was requested: what was actually read, retained and reused (source scope only). */
  scope?: ScopeReport;
}

// ---------------------------------------------------------------- sync

/**
 * Explicit sync of one source. Throws SOURCE_UNKNOWN for an unknown source
 * and STATE_LOCKED when the lease stays held; every other outcome is a result.
 */
export async function syncSource(site: SourceSite, sourceId: string, options: SyncOptions): Promise<SyncResult> {
  const source = findSource(site, sourceId);
  const now = options.now ?? (() => new Date());
  const selectedNow = async (): Promise<SyncResult['selected']> => {
    const s = await readSelection(site, source.id);
    return s ? { snapshot: s.snapshot, sequence: s.sequence, selected_at: s.selected_at } : null;
  };
  const result = async (status: SyncStatus, code: string | null, message: string, extra: Partial<SyncResult> = {}): Promise<SyncResult> => ({
    site: site.id,
    source: source.id,
    plugin: source.plugin,
    mode: isWorkingFolder(source) ? 'working-folder' : 'snapshot',
    status,
    accepted: status === 'selected' || status === 'unchanged',
    code,
    message,
    attempt: null,
    snapshot: null,
    selected: await selectedNow(),
    config_digest: source.configDigest,
    consistency: null,
    revision: null,
    binding: null,
    items: [],
    diagnostics: [],
    ...extra,
  });
  const kept = async (): Promise<string> => {
    const s = await readSelection(site, source.id);
    return s ? `snapshot ${s.snapshot} from ${s.selected_at} stays selected` : 'nothing is selected yet';
  };
  const resolved = resolvePluginSource(source, options.registry);
  if (!source.enabled || !resolved.ok) {
    const why = !source.enabled ? `source "${source.id}" is disabled (enabled: false)` : resolved.ok ? '' : resolved.message;
    const code = !source.enabled ? 'SOURCE_SYNC_FAILED' : resolved.ok ? 'SOURCE_SYNC_FAILED' : resolved.code;
    return result('failed', code, `sync is unavailable: ${why.replace(/\.$/, '')}. ${await kept()}; published pages are kept and its ownership stays reserved.`);
  }
  const credentials = await credentialsOf(resolved, providerOf(options), site.id);
  if (!credentials.ok) return result('failed', 'SOURCE_CONFIG_INVALID', credentials.message);
  const secrets = new SecretSet(Object.values(credentials.values));
  const redact = secrets.redact;
  const log = options.log ?? (() => {});
  const logger: RedactingLogger = {
    info: (message) => log('info', secrets.redactText(String(message))),
    warn: (message) => log('warn', secrets.redactText(String(message))),
  };
  const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
  const configDigest = source.configDigest;
  // The store is read before the lease: a slow store never blocks preview/publish.
  const ledger = needsLedger(site.sources);
  const fresh = ledger ? await phase('published-pages.read', () => readPublishedPages(site, options.publishedPages)) : null;

  // ---- accept (lease); with waitForRunning only while no other sync of the source runs (sync-wait.ts)
  const turn = await acceptInTurn(() => phase('state.accept', () => withStateLease(site, `sync ${source.id}: accept`, now, async (db) => {
    if (options.waitForRunning && sourceBusy(db, site.id, source.id)) return BUSY;
    let verification: { state: IdentityState; verified: boolean };
    let refusal: { code: string; message: string } | null = null;
    try {
      verification = ledger ? verifyIdentity(db, site.id, fresh, now) : { state: (ensureIdentityTables(db, site.id), readIdentityState(db, site.id)), verified: true };
    } catch (error) {
      if (!(error instanceof SourceError)) throw error;
      // Every verification failure keeps its own code (lost DB, foreign DB, stale backup, provenance, history limit).
      refusal = { code: error.code, message: error.message };
      verification = { state: readIdentityState(db, site.id), verified: false };
    }
    const { state, verified } = verification;
    const sequence = beginAttempt(db, { site: site.id, source: source.id, configDigest, now, link: options.linkAttempt && ((linkDb, attempt) => options.linkAttempt?.(linkDb, source.id, attempt)) });
    const refuse = (code: string, message: string): { refused: { code: string; message: string; sequence: number } } => {
      finishAttempt(db, { site: site.id, source: source.id, sequence, now, status: 'failed', code, snapshot: null, revision: null, binding: null, items: 0, errors: 1, warnings: 0, failedItems: [], diagnostics: [diag(source, 'sync', code, message)] });
      return { refused: { code, message, sequence } };
    };
    if (refusal !== null) return refuse(refusal.code, refusal.message);
    const bound = boundSourceProblems(state, site.sources);
    if (bound.length) return refuse(bound[0].code, bound.map((p) => p.message).join(' '));
    await removeStaleTemps(site, source.id, runningAttempts(db, site.id, source.id));
    return { state, verified, sequence, previous: await readSelection(site, source.id) };
  })), { signal: options.signal, maxMs: options.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS });
  if ('ended' in turn) return turn.ended === 'cancelled' ? result('cancelled', 'SOURCE_CANCELLED', `the sync was cancelled before it started (another sync of "${source.id}" was running); ${await kept()}`) : result('failed', 'SOURCE_SYNC_BUSY', `another sync of "${source.id}" was still running after ${options.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS} ms; this sync did not start. ${await kept()}`);
  const accepted = turn.accepted;
  if ('refused' in accepted) return result('failed', accepted.refused.code, `${accepted.refused.message} ${await kept()}.`, { attempt: accepted.refused.sequence, diagnostics: [diag(source, 'sync', accepted.refused.code, accepted.refused.message)] });
  const { state, sequence, previous } = accepted;
  const runAccepted = async (): Promise<SyncResult> => {
  await options.hooks?.afterAccept?.({ source: source.id, sequence, configDigest });

  // ---- acquire (no lease)
  const base = sourceDir(site, source.id);
  await mkdir(path.join(base, 'snapshots'), { recursive: true });
  const tmp = path.join(base, `tmp-${sequence}-${randomBytes(6).toString('hex')}`);
  await mkdir(path.join(tmp, 'files'), { recursive: true });
  await mkdir(path.join(tmp, 'scratch'), { recursive: true });
  const controller = new AbortController();
  const external = options.signal ?? null;
  const onExternal = (): void => controller.abort();
  if (external?.aborted) controller.abort();
  external?.addEventListener('abort', onExternal, { once: true });
  const timeoutMs = options.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const job: JobContext = {
    source,
    plugin: resolved.registered.plugin,
    limits,
    controller,
    external,
    deadline: Date.now() + timeoutMs,
    scratchRoot: path.join(tmp, 'scratch'),
    budget: { requests: 0 },
    redact,
    secrets,
    logger,
    policy: policyOf(options, source),
    root: tmp,
    scanDir: path.join(tmp, 'work', 'scan'),
    workDir: path.join(tmp, 'work'),
    stop: null,
    pending: new Set(),
    session: null,
    options,
    maxSnapshotBytes: options.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES,
    rate: fetchLedger(options, credentials.values),
    retryAfterMs: null,
    stateDir: site.stateDir,
    repositoryRequest: null,
    acquisition: null,
  };
  // ---- scope: the baseline (the selection captured at accept) and whether a scoped update is eligible
  const access = await accessPrincipal(site.stateDir, source.plugin, credentials.values);
  const scoping = await phase('scope.plan', () => planScope(site, source, resolved, options, previous, configDigest, access));
  let acquired: Complete | Incomplete;
  try {
    acquired = await phase('acquire', () => acquire(site, job, resolved, { tmp, state, previous, configDigest, maxSnapshotBytes: job.maxSnapshotBytes, credentials: credentials.values, ledger, baseline: scoping.baseline, plan: scoping.plan, report: scoping.report, evidence: evidenceMap(options.mediaEvidence), access }));
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', onExternal);
  }

  if (acquired.kind === 'incomplete') {
    await rm(tmp, { recursive: true, force: true });
    const { failure, scan } = acquired;
    const diagnostics = [...acquired.diagnostics, ...(acquired.diagnostics.some((d) => d.code === failure.code) ? [] : [diag(source, 'sync', failure.code, redact(failure.message), failure.retryable !== null ? { retryable: failure.retryable } : {})])];
    const failedItems = failure.status === 'rejected' ? failedItemsOf(diagnostics, acquired.pageIds, source.id) : [];
    await withStateLease(site, `sync ${source.id}: record`, now, async (db) => {
      finishAttempt(db, { site: site.id, source: source.id, sequence, now, status: failure.status, code: failure.code, snapshot: null, revision: scan?.revision ?? null, binding: scan?.binding ?? null, items: 0, errors: diagnostics.filter((d) => d.severity === 'error').length, warnings: diagnostics.filter((d) => d.severity === 'warning').length, failedItems, diagnostics: stored(diagnostics) });
    });
    const retryAfterMs = failure.retryAfterMs ?? job.retryAfterMs;
    return result(failure.status, failure.code, `${redact(failure.message)}; the new changes were NOT accepted, ${await kept()}`, { attempt: sequence, consistency: scan?.consistency ?? null, revision: scan?.revision ?? null, binding: scan?.binding ?? null, diagnostics, ...(retryAfterMs !== null ? { retryAfterMs } : {}), ...(job.acquisition ? { acquisition: job.acquisition.report } : {}), ...(acquired.scope ? { scope: acquired.scope } : {}) });
  }

  // ---- select (lease)
  const { snapshot } = acquired;
  await options.hooks?.beforeSelect?.({ source: source.id, sequence, snapshot });
  // A second store read just before the selection lease (concurrent same-database work is in the ledger itself).
  const freshAtSelect = ledger ? await phase('published-pages.read', () => readPublishedPages(site, options.publishedPages)) : null;
  const current = options.currentConfigDigest ? await options.currentConfigDigest(source.id) : configDigest;
  const done = { attempt: sequence, consistency: acquired.scan.consistency, revision: acquired.scan.revision, binding: acquired.scan.binding, items: acquired.items, diagnostics: acquired.diagnostics, ...(job.acquisition ? { acquisition: job.acquisition.report } : {}), ...(acquired.scope ? { scope: acquired.scope } : {}) };
  // A merge that retains baseline items selects only onto that same baseline (compare-and-set: snapshot AND sequence).
  const casBaseline = (acquired.scope?.mode === 'scoped' && acquired.scope.retained.length > 0) || acquired.keptTables ? scoping.plan?.baseline.selection ?? null : null;
  const finished = await phase('state.select', () => withStateLease(site, `sync ${source.id}: select`, now, (db) => selectAcquired(db, { site, source, sequence, now, configDigest, current, ledger, freshAtSelect, casBaseline, plan: scoping.plan, acquired, options })));
  await rm(tmp, { recursive: true, force: true });
  if (finished.status === 'selected' || finished.status === 'unchanged') return result(finished.status, null, finished.message, { ...done, snapshot });
  return result(finished.status, finished.code, `${finished.message}; the new changes were NOT accepted, ${await kept()}`, { ...done, ...finished.told });
  };
  try {
    return await runAccepted();
  } catch (error) {
    // An unexpected exception after acceptance: the attempt is recorded as failed (best effort), then rethrown.
    await withStateLease(site, `sync ${source.id}: record`, now, async (db) => {
      finishAttempt(db, { site: site.id, source: source.id, sequence, now, status: 'failed', code: 'SOURCE_SYNC_FAILED', snapshot: null, revision: null, binding: null, items: 0, errors: 1, warnings: 0, failedItems: [], diagnostics: [diag(source, 'sync', 'SOURCE_SYNC_FAILED', stripUrlPaths(redact(errorText(error))))] });
    }).catch(() => {});
    throw error;
  }

}

/** Sync of several sources (every one when `sourceIds` is null; disabled ones are skipped), one result each. */
export async function syncSources(site: SourceSite, sourceIds: readonly string[] | null, options: SyncOptions): Promise<SyncResult[]> {
  const ids = sourceIds ?? site.sources.map((s) => s.id);
  for (const id of ids) findSource(site, id); // SOURCE_UNKNOWN before any work
  const results: SyncResult[] = [];
  for (const id of ids) {
    const source = findSource(site, id);
    if (sourceIds === null && !source.enabled) {
      results.push(await skippedSync(site, source));
      continue;
    }
    results.push(await syncSource(site, id, options));
  }
  return results;
}

// The connection check and the pending listing run outside a sync: ./check-job.ts, ./list-items.ts.
export { checkSourceConnection } from './check-job.js';
