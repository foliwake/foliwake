// Bounded, read-only plugin sessions outside a sync: the connection check (dashboard «Check»,
// checkSourceConnection) and the pending listing (./list-items.ts). Moved out of coordinator.ts,
// whose job context, session and operation helpers they use as a sync does: credentials, secrets,
// limits, deadline and cancellation, a scratch folder removed with the session. No attempt, no
// lease, no snapshot, no binding.
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import path from 'node:path';

import type { Digest } from '../shared/canonical.js';
import type { CheckedSession } from './checked-session.js';
import type { SourceConfig } from './config.js';
import { resolvePluginSource } from './config.js';
import { DEFAULT_LIMITS, DEFAULT_MAX_SNAPSHOT_BYTES, type JobContext, type Limits, type SyncOptions, diag, endSession, errorCodeOf, fetchLedger, openSession, operate, pluginFailure, policyOf } from './coordinator.js';
import { JobFailure } from './job-errors.js';
import type { ConnectionResult, OperationContext, RedactingLogger, SourceDiagnostic } from './plugin-api.js';
import { SecretSet, redactDiagnostic } from './secrets.js';
import { type SourceSite, findSource } from './snapshots.js';
import { credentialsOf, providerOf } from './source-credentials.js';
import { type Checked, validateConnectionResult } from './validate.js';

/** What a check job hands its work (`withCheckJob`): the resolved source and the job's own operations. */
export interface CheckJob {
  /** The job itself, for the table reading a check shares with a sync. */
  job: JobContext;
  source: SourceConfig;
  credentials: Readonly<Record<string, string>>;
  redact: (text: string) => string;
  /** Whether a text carries a credential value of the source. */
  leaks: (text: string | null | undefined) => boolean;
  /** create() with the session context; `cache`: the sync's item-cache scope, null for none. */
  open: (cache: { configDigest: Digest; access: string } | null) => Promise<CheckedSession>;
  /** One plugin operation, bounded and validated as in a sync. */
  call: <T>(operation: SourceDiagnostic['operation'], run: (op: OperationContext) => Promise<unknown>, validate: (value: unknown) => Checked<T>) => Promise<T>;
  /** A thrown error as the job failure a sync would record (a plugin exception becomes SOURCE_SYNC_FAILED). */
  failure: (error: unknown) => JobFailure;
  /** The largest retryAfterMs a plugin reported in this job, else null. */
  retryAfterMs: () => number | null;
}

export type CheckOptions = Omit<SyncOptions, 'hooks' | 'currentConfigDigest' | 'reservations'> & { scratchDir: string };

/**
 * Runs `work` in a check job of one source. `refused`: the answer when the plugin or its
 * credentials cannot be used (no session is opened then). The session ends and the job folder is
 * removed whatever `work` does.
 */
export async function withCheckJob<T>(site: Pick<SourceSite, 'id' | 'sources'>, sourceId: string, options: CheckOptions, setup: { stateDir: string | null; defaultTimeoutMs: number }, refused: (code: string, message: string) => T, work: (check: CheckJob) => Promise<T>): Promise<T> {
  const source = findSource(site, sourceId);
  const resolved = resolvePluginSource(source, options.registry);
  if (!resolved.ok) return refused(resolved.code, resolved.message);
  const credentials = await credentialsOf(resolved, providerOf(options), site.id);
  if (!credentials.ok) return refused('SOURCE_CONFIG_INVALID', credentials.message);
  const secrets = new SecretSet(Object.values(credentials.values));
  const redact = secrets.redact;
  const log = options.log ?? (() => {});
  const logger: RedactingLogger = { info: (m) => log('info', secrets.redactText(String(m))), warn: (m) => log('warn', secrets.redactText(String(m))) };
  const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
  const controller = new AbortController();
  const external = options.signal ?? null;
  const onExternal = (): void => controller.abort();
  if (external?.aborted) controller.abort();
  external?.addEventListener('abort', onExternal, { once: true });
  const timeoutMs = options.timeoutMs ?? setup.defaultTimeoutMs;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  await sweepStaleChecks(options.scratchDir);
  const root = await mkdtemp(path.join(options.scratchDir, `check-${process.pid}-`));
  await mkdir(path.join(root, 'scratch'));
  const job: JobContext = {
    source,
    plugin: resolved.registered.plugin,
    limits,
    controller,
    external,
    deadline: Date.now() + timeoutMs,
    scratchRoot: path.join(root, 'scratch'),
    budget: { requests: 0 },
    redact,
    secrets,
    logger,
    policy: policyOf(options, source),
    root,
    scanDir: path.join(root, 'work', 'scan'),
    workDir: path.join(root, 'work'),
    stop: null,
    pending: new Set(),
    session: null,
    options,
    maxSnapshotBytes: options.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES,
    rate: fetchLedger(options, credentials.values),
    retryAfterMs: null,
    stateDir: setup.stateDir,
    repositoryRequest: null,
    acquisition: null,
  };
  const check: CheckJob = {
    job,
    source,
    credentials: credentials.values,
    redact,
    leaks: (text) => secrets.leaks(text),
    open: (cache) => openSession(job, resolved, credentials.values, cache),
    call: (operation, run, validate) => operate(job, operation, run, validate),
    failure: (error) => (error instanceof JobFailure ? error : pluginFailure(job, 'create', error)),
    retryAfterMs: () => job.retryAfterMs,
  };
  try {
    return await work(check);
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', onExternal);
    // As for a sync: the session ends before the folder is removed.
    await endSession(job);
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * Bounded, read-only connection check of one source (dashboard "Check").
 * Proves only the tested target/access, never a completed sync, and never
 * changes the accepted upstream binding.
 */
export async function checkSourceConnection(site: Pick<SourceSite, 'id' | 'sources'>, sourceId: string, options: CheckOptions): Promise<ConnectionResult> {
  const source = findSource(site, sourceId);
  const failed = (code: string, message: string): ConnectionResult => ({ ok: false, target: source.plugin, revision: null, binding: null, diagnostics: [diag(source, 'checkConnection', code, message)] });
  return withCheckJob(site, sourceId, options, { stateDir: null, defaultTimeoutMs: 30_000 }, failed, async (check) => {
    const { redact } = check;
    try {
      const active = await check.open(null);
      const checked = await check.call('checkConnection', (op) => active.call('checkConnection', [op]), validateConnectionResult);
      return { ...checked, target: redact(checked.target), binding: checked.binding === null ? null : redact(checked.binding), diagnostics: checked.diagnostics.map((d) => ({ ...redactDiagnostic(d, redact), source: source.id })) };
    } catch (error) {
      const failure = check.failure(error);
      return failed(failure.code, redact(failure.message));
    }
  });
}

// Check folders of processes that no longer run (a crash during a check).
async function sweepStaleChecks(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const m = /^check-(\d+)-/.exec(name);
    if (!m) continue;
    // This process's own check folders are removed by their own job.
    if (Number(m[1]) === process.pid) continue;
    let alive = true;
    try {
      process.kill(Number(m[1]), 0);
    } catch (error) {
      alive = errorCodeOf(error) === 'EPERM';
    }
    if (!alive) await rm(path.join(dir, name), { recursive: true, force: true });
  }
}
