// Acquisition of a source sync (moved from coordinator.ts): the plugin session opened, then three
// phases — discovery (acquire-discovery.ts), read (acquire-read.ts), materialize (acquire-materialize.ts)
// — and the session closed before anything is selected. Anything thrown inside is a failure of this
// source, never empty content: the first real error is the headline, a later one is listed below it.
import { rm } from 'node:fs/promises';
import path from 'node:path';

import type { Digest } from '../shared/canonical.js';
import { phase } from '../observability/timings.js';
import { stripUrlPaths } from './secrets.js';
import type { PluginSource } from './config.js';
import type { BindOutcome, BindRequest, IdentityState } from './identity.js';
import type { ScanHandle, SourceDiagnostic } from './plugin-api.js';
import type { AcquisitionRecord, ScopeReport } from './scoped.js';
import type { Selection, SnapshotId, SnapshotItem, SnapshotManifest, SourceSite } from './snapshots.js';
import type { Baseline, ScopePlan } from './scope-plan.js';
import type { SyncReplacements } from './page-replace.js';
import { JobFailure, firstRealFailure } from './job-errors.js';
import { type JobContext, diag, endSession, openSession, raced } from './sync-job.js';
import {
  type SnapshotBudget,
  type TablePlan,
  type TablesOutcome,
  acquireTables,
  keepBaseTables,
  checkFinalSnapshot,
} from '../collections/sync-tables.js';
import type { Discovered } from './acquire-discovery.js';
import { addRedirectRequests } from '../redirects/requests.js';
import { tableRequests } from '../collections/requests.js';
import { hasLiveRoot, planDocumentSync, planWithoutDocuments } from '../collections/document-plan.js';
import { acquireDocuments, keepBaseDocuments } from '../collections/document-sync.js';
import { liveInputsOf } from '../collections/live-inputs.js';
import { errorText } from './plugin-failure.js';
import { newSnapshotFiles, readItems } from './acquire-read.js';
import { discover } from './acquire-discovery.js';
import { materialize } from './acquire-materialize.js';
import type { CheckedSession } from './checked-session.js';
import { RelistNeeded, refuseUnlisted } from './unlisted.js';

export interface Complete {
  kind: 'complete';
  tmp: string;
  snapshot: SnapshotId;
  identity: Omit<SnapshotManifest, 'created_at'>;
  items: SnapshotItem[];
  requests: BindRequest[];
  outcome: BindOutcome;
  replace: SyncReplacements;
  scan: ScanHandle;
  diagnostics: SourceDiagnostic[];
  /** The acquisition record of this snapshot (written beside its manifest). */
  record: AcquisitionRecord;
  /** Native IDs of the snapshot's items that this attempt READ (the others were kept from the base). */
  readIds: string[];
  /** Kept items confirmed by an unchanged content fingerprint (verified like read ones). */
  confirmedIds: string[];
  /** The raw tables, or the documents of collections, were kept from the base snapshot (a scoped sync): it selects only onto that base. */
  keptTables?: boolean;
  /** What is wrong now with the catalog items its pages show, asked inside the lease of the selection. */
  itemsAtSelect(): Promise<SourceDiagnostic[]>;
  scope: ScopeReport | null;
}

export interface Incomplete {
  kind: 'incomplete';
  failure: JobFailure;
  scan: ScanHandle | null;
  diagnostics: SourceDiagnostic[];
  pageIds: Map<string, string>;
  scope: ScopeReport | null;
}

export interface AcquireContext {
  tmp: string;
  state: IdentityState;
  previous: Selection | null;
  configDigest: Digest;
  maxSnapshotBytes: number;
  credentials: Readonly<Record<string, string>>;
  ledger: boolean;
  /** The selected snapshot at accept, when it could be read (else null). */
  baseline: Baseline | null;
  plan: ScopePlan | null;
  /** The scope report started at accept (null: no scope requested). */
  report: ScopeReport | null;
  evidence: Map<string, Digest>;
  /** The access principal of this job's credentials (recorded with the snapshot). */
  access: string;
}

/** What the phases share: their diagnostics, the bound page IDs, the scan handle once there is one. */
export interface AcquireState {
  compilation?: import('./engine-render.js').LiveCompilation | undefined;
  diagnostics: SourceDiagnostic[];
  pageIds: Map<string, string>;
  handle: ScanHandle | null;
}

export async function acquire(
  site: SourceSite,
  job: JobContext,
  resolved: Extract<PluginSource, { ok: true }>,
  ctx: AcquireContext,
): Promise<Complete | Incomplete> {
  const { source, redact } = job;
  const registered = resolved.registered;
  const filesDir = path.join(ctx.tmp, 'files');
  const state: AcquireState = { diagnostics: [], pageIds: new Map<string, string>(), handle: null };
  const { diagnostics, pageIds } = state;
  const report = ctx.report;
  let result: Complete | Incomplete;
  try {
    // The plugin needs its private table paths before opening the scan.
    state.compilation = job.options.siteBlocks ? await raced(job, job.options.siteBlocks()) : undefined;
    job.tables = await tablePlanOf(job, state.compilation?.redirects);
    const active = await phase('session.open', () =>
      openSession(job, resolved, ctx.credentials, {
        configDigest: source.readConfigDigest ?? ctx.configDigest,
        access: ctx.access,
      }),
    );
    const opened = { active, registered, ctx: withDocuments(job, active, ctx), state, filesDir, base: ctx.plan };
    const once = (complete: boolean): Promise<Complete> => acquireOnce(site, job, opened, complete);
    result = await once(hasLiveRoot(job.documents)).catch(async (error: unknown) => {
      if (!(error instanceof RelistNeeded)) throw error;
      // A scoped listing (unlisted.ts) could not decide alone: everything is listed, as a full discovery does.
      diagnostics.length = 0;
      pageIds.clear();
      await rm(filesDir, { recursive: true, force: true });
      return once(true);
    });
  } catch (error) {
    // Anything thrown inside the job is a failure of this source, never empty content.
    const raised =
      error instanceof JobFailure
        ? error
        : new JobFailure('SOURCE_SYNC_FAILED', `the sync failed: ${stripUrlPaths(redact(errorText(error)))}`);
    // The first real error is reported; one raised after it is listed below it.
    const { failure, secondary } = firstRealFailure(raised, diagnostics);
    if (secondary)
      diagnostics.push(diag(source, 'sync', secondary.code, `after the first error: ${redact(secondary.message)}`));
    result = { kind: 'incomplete', failure, scan: state.handle, diagnostics, pageIds, scope: report };
  }
  // The session ends (close() settled, work/ removed) before anything is selected or deleted.
  await phase('session.close', () => endSession(job));
  // Engine warnings of the acquisition (e.g. ACQUISITION_CACHE_OVER_LIMIT) join the attempt's
  // diagnostics; they are not part of the snapshot identity. Info notes stay in the report and logs.
  for (const n of job.acquisition?.report.notes ?? [])
    if (n.severity === 'warning')
      result.diagnostics.push(diag(source, 'sync', n.code, n.message, { severity: 'warning' }));
  return result;
}

/**
 * What a sync of a source with documents of live collections does otherwise: it lists the whole source, so a requested
 * scope reads every page (an incremental sync still keeps the unchanged ones).
 */
function withDocuments(job: JobContext, active: CheckedSession, ctx: AcquireContext): AcquireContext {
  if (job.documents === undefined) return ctx;
  const isAble = active.has('listCollectionDocuments') && active.has('readCollectionDocument');
  if (!isAble) job.documents = planWithoutDocuments(job.documents, job.source.plugin);
  if (!hasLiveRoot(job.documents) || !ctx.report?.requested) return ctx;
  const message = 'collections read documents of this source, which needs a listing of the whole source';
  ctx.report.fallback ??= { code: 'SCOPED_UNSUPPORTED', message };
  return { ...ctx, plan: null };
}

interface Opened {
  /** The plan of the sync as accepted: what its documents may be kept from. */
  base: ScopePlan | null;
  active: CheckedSession;
  registered: Extract<PluginSource, { ok: true }>['registered'];
  ctx: AcquireContext;
  state: AcquireState;
  filesDir: string;
}

// Discovery, read and materialize; `complete`: list the whole source even for a requested scope.
async function acquireOnce(site: SourceSite, job: JobContext, opened: Opened, complete: boolean): Promise<Complete> {
  const { active, registered, ctx, state, filesDir } = opened;
  const found = await discover(site, job, active, registered, ctx, state, complete);
  const snapshotFiles = newSnapshotFiles(filesDir);
  const steps = await readItems(job, found, snapshotFiles);
  const { unretain } = steps;
  const guarded: typeof unretain = (ids, why) => {
    refuseUnlisted(found.unlisted, ids, `kept item(s) must be read again (${why})`);
    return unretain(ids, why);
  };
  const budget = { used: steps.bytes, max: ctx.maxSnapshotBytes };
  const documents = await documentsOf(job, opened, found, budget);
  const available = { ...budget, max: budget.max - (documents?.bytes ?? 0) };
  const tables = await tablesOf(job, active, ctx, found, { written: snapshotFiles.written, budget: available });
  const done = await materialize(site, job, ctx, found, snapshotFiles, guarded, tables, documents);
  if (tables?.kept || documents?.kept) done.keptTables = true;
  // After the link closure: the final files and tables, together, against the budget and the reserved inputs.
  const final = { tmp: ctx.tmp, files: done.identity.files, max: available.max, tables };
  if (tables || documents) await checkFinalSnapshot(job, final);
  return done;
}

/** The table files of this sync: the collections of the live, waiting and prepared code that name the source. */
export async function tablePlanOf(
  job: JobContext,
  redirects?: import('@foliwake/release-formats/site-config').RedirectSource[],
): Promise<TablePlan | null> {
  const refused = (await job.options.documentsProblem?.()) ?? null;
  if (refused !== null) throw new JobFailure('COLLECTION_DOCUMENTS_OFF', refused, 'rejected');
  const configured = job.options.collections ? await raced(job, job.options.collections()) : null;
  const configs = configured ?? { live: null, waiting: null };
  const { requests, problems } = tableRequests(configs, job.source.id);
  if (redirects) addRedirectRequests(requests, redirects, job.source.id);
  job.documents = planDocumentSync(configs, job.source.id, await liveInputsOf(job, configs, requests));
  const codeProblems = [
    ...(configs.problems ?? []).map((message) => ({ role: 'waiting' as const, message })),
    ...(configs.preparedProblems ?? []).map((message) => ({ role: 'prepared' as const, message })),
  ];
  if (requests.length === 0 && problems.length === 0 && codeProblems.length === 0) return null;
  const { live, waiting, prepared = null } = configs;
  return { live, waiting, ...(prepared ? { prepared } : {}), requests, problems, codeProblems };
}

/** Whether a sync of named items is still one after discovery. */
const isScoped = ({ report }: AcquireContext): boolean => !!report?.requested && report.fallback === null;

/** The documents of collections, kept from the selected snapshot where they are unchanged; null without any. */
async function documentsOf(job: JobContext, opened: Opened, { scan, scope }: Discovered, budget: SnapshotBudget) {
  const { documents: plan } = job;
  if (!plan) return null;
  const { active: session, base, ctx, registered } = opened;
  if (scope.plan && isScoped(ctx)) return keepBaseDocuments(job, plan, scope.plan, ctx.tmp);
  const concurrency = registered.descriptor.capabilities.concurrentReads ?? 1;
  const from = { session, scan, tmp: ctx.tmp, budget, base, concurrency };
  return phase('collections.documents', () => acquireDocuments(job, plan, from));
}

/**
 * Reads the tables. A sync that reads only named items keeps those of its base snapshot, but only while the scoped
 * plan is still in effect after discovery (no fallback: same credentials, configuration and upstream binding); the
 * selection then compares-and-sets on that base (coordinator.ts `casBaseline`).
 */
async function tablesOf(
  job: JobContext,
  session: CheckedSession,
  ctx: AcquireContext,
  found: Discovered,
  files: { written: ReadonlyMap<string, unknown>; budget: SnapshotBudget },
): Promise<TablesOutcome | null> {
  const plan = found.scope.plan;
  const outcome =
    plan && isScoped(ctx)
      ? await keepBaseTables(plan.baseline, ctx.tmp, files.budget)
      : job.tables
        ? await acquireTables(job, session, { ...found.scan, tmp: ctx.tmp, budget: files.budget }, job.tables)
        : null;
  return outcome;
}
