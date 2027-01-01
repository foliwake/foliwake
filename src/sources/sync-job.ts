// Job plumbing of a source sync (moved from coordinator.ts): the job context, the plugin session
// (create, bounded close), one plugin operation with its own context, scratch folder and checks,
// the race against cancellation and the time limit, and the diagnostics/failures they produce.
// check-job.ts (connection check) and list-items.ts (pending listing) use the same plumbing.
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';

import type { Digest } from '../shared/canonical.js';
import type { DocumentSyncPlan } from '../collections/document-sync.js';
import type { TablePlan } from '../collections/sync-tables.js';
import { sessionTables } from '../collections/requests.js';
import { type RequestBudget, countRequest, fetchBudgetOf } from './request-budget.js';
import type { CollectionSyncOptions } from '../collections/sync-options.js';
import { phase, phaseSync } from '../observability/timings.js';
import {
  type FetchBudget,
  type FetchLedger,
  type NetworkPolicy,
  createApprovedFetch,
  reportRateLimit,
} from './approved-fetch.js';
import { type HostLedger, sharedLedger } from './acquisition/ledger.js';
import { AcquisitionSession } from './acquisition/acquire.js';
import type { CheckedRepositoryRequest } from './acquisition/request.js';
import { diskUsage, freeBytes, minFreeBytes } from './disk.js';
import type { SecretSet } from './secrets.js';
import type { PluginSource, SourceConfig } from './config.js';
import type { OperationContext, RedactingLogger, SourceDiagnostic } from './plugin-api.js';
import type { LoadedPlugin } from './registry.js';
import { type CheckedSession, SESSION_METHODS, checkSession } from './checked-session.js';
import { sourceIgnores } from './listed-paths.js';
import { itemCacheScope, sessionContext } from './session-context.js';
import { JobFailure, isMissingFolder } from './job-errors.js';
import { pluginFailure } from './plugin-failure.js';
import type { Checked } from './validate.js';
import type { BlobLookup } from '../files/pointed.js';
import type { KindLimit } from '../files/size-limits.js';
import type { Limits, SyncOptions } from './coordinator.js';
import type { SyncAssets } from './sync-assets.js';

const CLOSE_TIMEOUT_MS = 5000;
/** After cancellation or a limit: how long the engine waits for a plugin operation to settle before cleanup. */
export const DEFAULT_CANCEL_GRACE_MS = 10_000;

/**
 * Sync options about the site, sent to readPage: its own hosts and its data extensions (ReadPageRequest); and its
 * collections, whose table files the sync reads (collections/sync-options.ts).
 */
export interface SiteHostsOption extends CollectionSyncOptions {
  /** The site's own hosts (live, aliases, preview base): a plugin may write a link to one as a root path. */
  siteHosts?: readonly string[];
  /** The site's data setting is on: links to these extensions name data files. Absent: data files are off. */
  dataExtensions?: readonly string[];
  /** Each data kind's limit on the site (engine-side only, never sent to a plugin); absent: the defaults. */
  dataLimits?: Readonly<Record<string, KindLimit>>;
  /**
   * Where a pointer's blob is looked for before a snapshot can be selected (file-layer §4; engine-side only): the
   * site's store. Absent: a page with a pointer fails the sync (CONTENT_POINTER_UNVERIFIED).
   */
  pointerBlobs?: BlobLookup;
  /** The site's media catalog (engine-side only): absent, a page that names an item of it fails the sync. */
  assets?: SyncAssets;
}

export interface JobContext {
  source: SourceConfig;
  plugin: LoadedPlugin;
  limits: Limits;
  controller: AbortController;
  external: AbortSignal | null;
  deadline: number;
  scratchRoot: string;
  budget: FetchBudget;
  redact: (text: string) => string;
  secrets: SecretSet;
  logger: RedactingLogger;
  policy: NetworkPolicy;
  /** The job folder (scratch and work/ live inside it). */
  root: string;
  /** `op.scanDir`, the same for every operation of the session. */
  scanDir: string;
  /** The session's work folder (holds scanDir); removed when the session ends. */
  workDir: string;
  /** Why a limit stopped the job (download, disk, requests), or null. */
  stop: string | null;
  /** Plugin operations still running (awaited, bounded, before cleanup). */
  pending: Set<Promise<unknown>>;
  session: CheckedSession | null;
  options: Pick<
    SyncOptions,
    | 'env' | 'cancelGraceMs' | 'minFreeBytes' | 'testSeams' | 'limits' | 'acquisition' | 'siteBlocks'
    | 'siteHosts' | 'dataExtensions' | 'dataLimits' | 'onProgress' | 'collections' | 'collectionVersions'
    | 'tableLimits' | 'tableSeams' | 'assets'
  >;
  /** Snapshot budget: the default download/disk budget of a session. */
  maxSnapshotBytes: number;
  /** The shared host rate ledger for op.fetch (lazy: opened on the first request). */
  rate: FetchLedger;
  /** The largest retryAfterMs a page or media error reported (GAQ-14), else null. */
  retryAfterMs: number | null;
  /** The site's state directory (the acquisition cache lives there); null for a connection check. */
  stateDir: string | null;
  /** The checked repository request of this session (requestRepository during create()). */
  repositoryRequest: CheckedRepositoryRequest | null;
  /** The engine's Git acquisition of this session, when requested. */
  acquisition: AcquisitionSession | null;
  /** The table files this sync reads (structured-content.md §5.5), planned before the session opens; absent: none. */
  tables?: TablePlan | null;
  documents?: DocumentSyncPlan | undefined;
  /** Requests and bytes spent for the code waiting in preview, counted apart from the job's (request-budget.ts). */
  waitingBudget?: FetchBudget;
}

// The job's ledger view: the ledger is opened on first use; the principal of
// credentialed requests is the HMAC of the source's configured credential
// values (stable identity, never a runtime access token — GAQ-12).
export function fetchLedger(
  options: Pick<SyncOptions, 'hostLedger'>,
  credentials: Readonly<Record<string, string>>,
): FetchLedger {
  let ledger: HostLedger | null = null;
  let principal: string | null = null;
  const open = (): HostLedger => (ledger ??= options.hostLedger ?? sharedLedger());
  return {
    get ledger() {
      return open();
    },
    get principal() {
      return (principal ??= open().principal(Object.values(credentials)));
    },
    contexts: new WeakMap(),
  };
}

function aborted(job: JobContext): JobFailure {
  if (job.stop !== null) return new JobFailure('SOURCE_LIMIT_EXCEEDED', job.stop);
  if (job.external?.aborted) return new JobFailure('SOURCE_CANCELLED', 'the sync was cancelled', 'cancelled');
  return new JobFailure('SOURCE_LIMIT_EXCEEDED', 'the sync reached its time limit');
}

// Stops the job because a limit was exceeded (the first reason wins).
function stopJob(job: JobContext, why: string): void {
  if (job.stop === null && !job.controller.signal.aborted) job.stop = why;
  job.controller.abort();
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms).unref());

// Bounded wait for aborted plugin operations to settle.
async function settlePending(job: JobContext): Promise<void> {
  if (job.pending.size === 0) return;
  await Promise.race([
    Promise.allSettled([...job.pending]),
    sleep(job.options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS),
  ]);
}

/**
 * Ends the session: close() (bounded), aborted operations awaited (bounded)
 * and `work/` removed.
 */
export async function endSession(job: JobContext): Promise<void> {
  if (job.session) {
    const closing = job.session.close().catch(() => {});
    await Promise.race([closing, sleep(CLOSE_TIMEOUT_MS)]);
  }
  await settlePending(job);
  await job.acquisition?.close();
  job.secrets.close();
  await rm(job.workDir, { recursive: true, force: true });
}

/**
 * The job's download and disk budgets: test/CLI override, then the source's operator setting, the plugin's deployment
 * entry, then the default (the snapshot budget).
 */
function applyBudgets(job: JobContext, resolved: Extract<PluginSource, { ok: true }>): void {
  const pick = (key: 'maxDownloadBytes' | 'maxDiskBytes'): number =>
    job.options.limits?.[key] ?? job.source[key] ?? resolved.registered.limits?.[key] ?? job.maxSnapshotBytes;
  job.limits.maxDownloadBytes = pick('maxDownloadBytes');
  job.limits.maxDiskBytes = pick('maxDiskBytes');
  job.budget.maxDownloadBytes = job.limits.maxDownloadBytes;
  job.budget.downloaded = 0;
  job.budget.onLimit = (why) => stopJob(job, why);
}

// One disk check: the job's scanDir + scratchDir against maxDiskBytes, and the free-space floor.
async function checkDisk(job: JobContext): Promise<void> {
  const max = job.limits.maxDiskBytes;
  if (max !== undefined) {
    const used = (await diskUsage(job.scanDir)) + (await diskUsage(job.scratchRoot));
    if (used > max)
      return stopJob(
        job,
        `the job used more than its disk limit of ${max} bytes (scanDir + scratchDir; checked after each operation, so an overshoot within one operation is possible)`,
      );
  }
  const floor = minFreeBytes(job.options);
  if (floor > 0) {
    const free = await freeBytes(job.scanDir).catch(() => null);
    if (free !== null && free < floor) stopJob(job, `free disk space fell below the floor of ${floor} bytes`);
  }
}

/**
 * create() with the session context (session-context.ts; `cache`: the item cache scope of a sync,
 * null for a connection check), then — before the first operation — the budgets and the free-space floor.
 */
export async function openSession(
  job: JobContext,
  resolved: Extract<PluginSource, { ok: true }>,
  credentials: Readonly<Record<string, string>>,
  cache: { configDigest: Digest; access: string } | null,
): Promise<CheckedSession> {
  let creating = true;
  const context = sessionContext({
    sourceId: job.source.id,
    credentials,
    credentialNames: resolved.registered.descriptor.credentialSchema.map((f) => f.name),
    httpsPorts: job.source.httpsPorts ?? [],
    logger: job.logger,
    secrets: job.secrets,
    creating: () => creating,
    repository: { get: () => job.repositoryRequest, set: (request) => (job.repositoryRequest = request) },
    itemCache: itemCacheScope(job.stateDir, job.source, resolved.registered, cache),
    dataExtensions: job.options.dataExtensions,
    ignoresPath: sourceIgnores(job.source),
    ...sessionTables(job.tables?.requests),
    collectionDocumentRoot: job.documents?.rootOf,
  });
  let created: unknown;
  try {
    created = await raced(
      job,
      resolved.registered.plugin.create(Object.freeze(structuredClone({ ...resolved.settings })), context),
    );
  } catch (error) {
    if (error instanceof JobFailure) throw error;
    throw pluginFailure(job, 'create', error);
  } finally {
    creating = false;
  }
  const session = checkSession(created);
  if (!session)
    throw new JobFailure(
      'SOURCE_INVALID_OUTPUT',
      `plugin "${job.source.plugin}" create() did not return a session with ${SESSION_METHODS.join(', ')}`,
    );
  job.session = session;
  applyBudgets(job, resolved);
  if (job.repositoryRequest) {
    const request = job.repositoryRequest;
    job.acquisition = new AcquisitionSession({
      stateDir: job.stateDir,
      sourceId: job.source.id,
      request,
      token: request.auth ? (credentials[request.auth.credential] ?? null) : null,
      secrets: job.secrets,
      ledger: job.rate.ledger,
      budget: job.budget,
      limits: job.limits,
      policy: job.policy,
      httpsPorts: job.source.httpsPorts ?? [],
      options: job.options.acquisition,
      seam: job.options.testSeams?.acquisition,
      log: (level, message) => (level === 'info' ? job.logger.info(message) : job.logger.warn(message)),
    });
  }
  await mkdir(job.scanDir, { recursive: true, mode: 0o700 });
  const floor = minFreeBytes(job.options);
  const free = floor > 0 ? await freeBytes(job.scanDir).catch(() => null) : null;
  if (free !== null && free < floor)
    throw new JobFailure(
      'SOURCE_LIMIT_EXCEEDED',
      `free disk space (${free} bytes) is below the floor of ${floor} bytes; the job does not start`,
    );
  return session;
}

// Runs a promise until it settles or the job is cancelled/out of time.
export function raced<T>(job: JobContext, work: Promise<T>): Promise<T> {
  if (job.controller.signal.aborted) return Promise.reject(aborted(job));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(aborted(job));
    job.controller.signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        job.controller.signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        job.controller.signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

// One plugin operation with its own OperationContext and scratch directory; the result is validated.
export async function operate<T>(
  job: JobContext,
  operation: SourceDiagnostic['operation'],
  run: (op: OperationContext) => Promise<unknown>,
  validate: (value: unknown) => Checked<T>,
  budget: RequestBudget = 'job',
): Promise<T> {
  // The deadline is checked here too, so a time limit holds whatever the timer's scheduling.
  if (!job.controller.signal.aborted && Date.now() >= job.deadline) job.controller.abort();
  if (job.controller.signal.aborted) throw aborted(job);
  if (countRequest(job, budget) > job.limits.maxRequests)
    throw new JobFailure(
      'SOURCE_LIMIT_EXCEEDED',
      `more than ${job.limits.maxRequests} requests: the sync is incomplete`,
    );
  const scratchDir = await mkdtemp(path.join(job.scratchRoot, `${operation}-`)).catch((error: unknown) => {
    if (!isMissingFolder(error)) throw error;
    throw new JobFailure(
      'SOURCE_SYNC_INTERRUPTED',
      `the temporary folder of this sync (${path.basename(job.root)}) was removed while it ran (by another sync or cleanup of this source); nothing was selected. Sync again.`,
      'failed',
      null,
      true,
    );
  });
  const op: OperationContext = {
    signal: job.controller.signal,
    deadline: job.deadline,
    limits: { ...job.limits },
    scratchDir,
    scanDir: job.scanDir,
    fetch: createApprovedFetch({
      signal: job.controller.signal,
      deadline: job.deadline,
      limits: job.limits,
      budget: fetchBudgetOf(job, budget),
      policy: job.policy,
      secrets: job.secrets.values,
      rate: job.rate,
    }),
    reportRateLimit: (response, report) => reportRateLimit(job.rate, response, report),
    ...(job.acquisition
      ? { repository: job.acquisition.access({ signal: job.controller.signal, deadline: job.deadline }) }
      : {}),
    logger: job.logger,
  };
  // Opt-in timings: the plugin's own work, separate from the engine's checks below.
  const work = phase('plugin', () => Promise.resolve().then(() => run(op)));
  job.pending.add(work);
  void work.then(
    () => job.pending.delete(work),
    () => job.pending.delete(work),
  );
  let value: unknown;
  try {
    value = await raced(job, work);
    // The disk budget and the free-space floor are checked after each operation (and at start).
    await checkDisk(job);
    if (job.controller.signal.aborted) throw aborted(job);
  } catch (error) {
    if (error instanceof JobFailure) throw error;
    throw pluginFailure(job, operation, error);
  } finally {
    // An aborted operation may still be writing: wait for it (bounded) before removing its folder.
    if (job.pending.has(work)) await settlePending(job);
    await rm(scratchDir, { recursive: true, force: true });
  }
  const checked = phaseSync('engine.check', () => validate(value));
  if (!checked.ok)
    throw new JobFailure(
      'SOURCE_INVALID_OUTPUT',
      `plugin "${job.plugin.descriptor.id}" ${operation}: ${job.redact(checked.problem)}`,
      operation === 'scan' || operation === 'list' ? 'failed' : 'rejected',
    );
  return checked.value;
}

export function diag(
  source: SourceConfig,
  operation: SourceDiagnostic['operation'],
  code: string,
  message: string,
  extra: Partial<SourceDiagnostic> = {},
): SourceDiagnostic {
  return {
    code,
    severity: 'error',
    operation,
    source: source.id,
    nativeId: null,
    origin: null,
    message,
    fix: null,
    retryable: false,
    ...extra,
  };
}

// One source's allowance never applies to another: the policy is the source's own operator setting.
export const policyOf = (options: Pick<SyncOptions, 'network' | 'testSeams'>, source: SourceConfig): NetworkPolicy =>
  options.network ?? {
    allowHosts: [...source.allowPrivateHosts],
    ...(options.testSeams?.resolve ? { resolve: options.testSeams.resolve } : {}),
  };
