// The executor: takes accepted rows and runs their work. One code for every
// owner: the CLI runs the work in its own process to the end, the admin in its
// process, a remote worker later. A client sees only the row.
//
// Acceptance and execution are separate: `accept` writes a `queued` row, the
// executor claims it (owner, lease, a new `claim_generation`), runs the
// existing engine code, writes progress and the outcome only while it holds
// the claim, and after a commit owns the cache refresh. A lease that runs out
// only allows recovery to look at the row; it neither retries the work nor
// breaks the engine's `state_lock`.
import { hostname } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';

import { observeOperation } from '../../observability/operation.js';
import { canonicalJson, sha256Hex } from '../../shared/canonical.js';
import { processStart } from '../../shared/state-lock.js';
import type { Site } from '../../sites/config.js';
import { toCoreFailure } from '../errors.js';
import { type Grant, organizationOf, requireSiteAccess } from '../grants.js';
import { actionsOfOperation } from '../permissions.js';
import type { CoreRuntime, CoreSite } from '../runtime.js';
import type { Delivery, Operation, OperationKind, Step } from './schemas.js';
import { type LinkKind, type OperationRow, type OperationTable, type Outcome, type Owner, insertLink, openOperationTable } from './table.js';

/** What a handler gets to do its work. */
export interface WorkContext {
  operation: Operation;
  /** Who asked: what the engine records as `requested_by`. */
  principal: string;
  /** The grant it was submitted with (a storage reset submits its own steps with it). */
  grant: Grant;
  /** The input as accepted (checked by the operation's schema). */
  input: unknown;
  site: CoreSite;
  settings: Site;
  runtime: CoreRuntime;
  /** Aborted when a cancel request arrives while the work says it can stop. */
  signal: AbortSignal;
  stage(name: string): void;
  steps(steps: Step[]): void;
  cancellable(on: boolean): void;
  /** For the publisher's `linkIntent`: runs in the transaction that inserts the intent. */
  linkIntent(db: DatabaseSync, intentId: string): void;
  /** For the coordinator's `linkAttempt`: runs in the transaction that begins the attempt. */
  linkAttempt(db: DatabaseSync, source: string, sequence: number): void;
  /** For the branch manager's `linkIntent`: runs in the transaction that inserts its intent. */
  linkBranchIntent(db: DatabaseSync, intentId: string): void;
  /**
   * For the branch manager's deletion `begin`, which writes no intent: links its evidence (JSON) in the
   * transaction on the state database, after the deletion's checks and before its first store write.
   */
  linkBranchDelete(db: DatabaseSync, evidence: string): void;
  /**
   * Under the engine's `state_lock`, on its connection, before a step that cannot be undone (a sync's
   * selection): `ok` makes the operation non-cancellable in the same write; a recorded cancel request
   * gives `cancelled`, a lost claim `claim-lost`.
   */
  commitBoundary(db: DatabaseSync): 'ok' | 'cancelled' | 'claim-lost';
}

export interface Work {
  outcome: Outcome;
  /** After a commit with `delivery.state: 'pending'`: the bounded cache refresh of this operation. */
  deliver?: (signal: AbortSignal) => Promise<Delivery>;
  /** Releases what the work kept open for its delivery; called once, at the end. */
  close?: () => void;
}

export type Handler = (context: WorkContext) => Promise<Work>;

export interface ExecutorOptions {
  handlers: Readonly<Partial<Record<OperationKind, Handler>>>;
  leaseMs?: number;
  heartbeatMs?: number;
  now?: () => Date;
}

export interface Submission {
  runtime: CoreRuntime;
  grant: Grant;
  site: CoreSite;
  kind: OperationKind;
  input: unknown;
  /** What the retry key is checked against, when the input stored is not the request itself; default the input. */
  request?: unknown;
  idempotencyKey: string | null;
  /** Refuses a new request (it throws). A retry of an accepted one is not asked again: what it named may be gone. */
  check?: () => void | Promise<void>;
}

/** Whether an earlier request has this retry key: `accept` answers that one, or refuses another request with it. */
function isRetry(table: OperationTable, { site, kind, idempotencyKey }: Submission): boolean {
  return idempotencyKey !== null && table.byKey(site.id, kind, idempotencyKey) !== null;
}

/** The table of the site's operations, once the request may be accepted; closed again when it is refused. */
async function tableFor(submission: Submission, dbPath: string): Promise<OperationTable> {
  const table = await openOperationTable(dbPath);
  try {
    if (!isRetry(table, submission)) await submission.check?.();
    return table;
  } catch (error) {
    table.close();
    throw error;
  }
}

interface Acceptance {
  isClosed: boolean;
  leaseMs: number;
  now: Date;
}

/** The row of the request, or of the earlier one with its retry key. Whatever refuses it closes the table. */
function acceptedIn(table: OperationTable, submission: Submission, { isClosed, leaseMs, now }: Acceptance) {
  const { kind, site, input, request = input, grant, idempotencyKey } = submission;
  const work = { kind, org: organizationOf(site), site: site.id, input, principal: grant.principal, idempotencyKey };
  try {
    if (isClosed) throw new Error('the executor is closed');
    const leaseUntil = now.getTime() + leaseMs;
    return table.accept({ ...work, requestHash: requestHash(kind, request), leaseUntil, now });
  } catch (error) {
    table.close();
    throw error;
  }
}

export const DEFAULT_LEASE_MS = 30_000;

/** This process, as the owner of a claim. */
export const thisProcess = (): Owner => ({ host: hostname(), pid: process.pid, start: processStart(process.pid) });

/** The hash a retry key is stored with: the same key must come with the same request. */
export const requestHash = (kind: OperationKind, input: unknown): string => sha256Hex(canonicalJson({ kind, input }));

export function createExecutor({ handlers, leaseMs = DEFAULT_LEASE_MS, heartbeatMs = Math.floor(leaseMs / 3), now = () => new Date() }: ExecutorOptions) {
  const owner = thisProcess();
  const running = new Set<Promise<void>>();
  const admissions = new Set<Promise<Operation>>();
  const closing = new AbortController();

  async function run(submission: Submission, settings: Site, table: OperationTable, row: OperationRow): Promise<void> {
    const { operation } = row;
    const generation = table.claim(operation.id, { state: 'queued', generation: row.claimGeneration }, owner, now().getTime() + leaseMs);
    if (generation === null) return; // cancelled meanwhile, or another executor took it
    const controller = new AbortController();
    let linked = false;
    const heartbeat = setInterval(() => {
      if (!table.renew(operation.id, generation, now().getTime() + leaseMs)) controller.abort();
      else if (table.get(operation.site, operation.id)?.operation.cancelRequested) controller.abort();
    }, heartbeatMs);
    heartbeat.unref();
    const holdsClaim = (db: DatabaseSync): boolean => Number(db.prepare('SELECT claim_generation FROM core_operations WHERE id = ?').get(operation.id)?.claim_generation) === generation;
    // A worker that lost its claim starts no engine record: the throw rolls back the record's insert.
    const link = (db: DatabaseSync, kind: LinkKind, ref: string): void => {
      if (!holdsClaim(db)) throw new Error(`operation ${operation.id} lost its claim; nothing was started`);
      insertLink(db, operation.id, kind, ref);
      linked = true;
    };
    const commitBoundary = (db: DatabaseSync): 'ok' | 'cancelled' | 'claim-lost' => {
      const passed = db.prepare('UPDATE core_operations SET cancellable = 0 WHERE id = ? AND claim_generation = ? AND cancel_requested = 0').run(operation.id, generation).changes === 1;
      if (passed) return 'ok';
      return holdsClaim(db) ? 'cancelled' : 'claim-lost';
    };
    const write = (patch: Parameters<OperationTable['progress']>[2]): void => {
      table.progress(operation.id, generation, patch);
    };
    let work: Work;
    try {
      // Permissions again, as the work starts: a queued row can wait.
      const [first, ...more] = actionsOfOperation(operation.kind, row.input);
      const site = await requireSiteAccess({ runtime: submission.runtime, grant: submission.grant }, operation.site, first);
      for (const action of more) await requireSiteAccess({ runtime: submission.runtime, grant: submission.grant }, operation.site, action);
      work = await handlers[operation.kind]!({
        operation,
        principal: submission.grant.principal,
        grant: submission.grant,
        input: row.input,
        site,
        settings,
        runtime: submission.runtime,
        signal: controller.signal,
        stage: (stage) => write({ stage }),
        steps: (steps) => write({ steps }),
        cancellable: (on) => write({ cancellable: on }),
        linkIntent: (db, intentId) => link(db, 'intent', intentId),
        linkAttempt: (db, source, sequence) => link(db, 'attempt', `${source}#${sequence}`),
        linkBranchIntent: (db, intentId) => link(db, 'branch', intentId),
        linkBranchDelete: (db, evidence) => link(db, 'branch-delete', evidence),
        commitBoundary,
      });
    } catch (error) {
      clearInterval(heartbeat);
      // After the engine recorded something, only recovery can say what happened.
      const coreError = toCoreFailure(error).coreError;
      submission.runtime.logDetail(String(error instanceof Error ? error.stack : error));
      table.finish(operation.id, generation, linked ? { state: 'unknown', error: coreError } : { state: 'failed', error: coreError }, now());
      return;
    }
    // From here the work may hold what its delivery needs (work.close releases it).
    try {
      if (!table.finish(operation.id, generation, work.outcome, now())) return; // the claim was lost: recovery decides
      if (work.deliver && work.outcome.delivery?.state === 'pending') table.deliver(operation.id, generation, await deliveryOf(work.deliver, submission));
    } finally {
      clearInterval(heartbeat);
      work.close?.();
    }
  }

  // The outcome is written; a failing refresh changes only the delivery, never the outcome.
  async function deliveryOf(deliver: NonNullable<Work['deliver']>, submission: Submission): Promise<Delivery> {
    try {
      return await deliver(closing.signal);
    } catch (error) {
      submission.runtime.logDetail(String(error instanceof Error ? error.stack : error));
      return { state: 'pending', reason: 'the cache refresh could not run; recovery retries it' };
    }
  }

  // Accepts the request (or finds the one its retry key made) and starts it. The shutdown check and the
  // acceptance run without an await between them: a request is refused, or accepted and running.
  async function admit(submission: Submission): Promise<Operation> {
    const settings = await submission.runtime.siteSettings(submission.site.id);
    const table = await tableFor(submission, settings.dbPath);
    const { row, created } = acceptedIn(table, submission, { isClosed: closing.signal.aborted, leaseMs, now: now() });
    if (!created) {
      table.close();
      return row.operation;
    }
    const observed = {
      kind: submission.kind,
      operation: row.operation.id,
      site: submission.site.id,
      org: organizationOf(submission.site),
      privateValues: submission.site.privateValues,
      // Recorded before the submission answers, so its answer carries the trace as a later read does.
      recordTrace: (traceId: string) => {
        const trace = table.recordTrace(row.operation.id, traceId);
        if (trace) row.operation.trace = trace;
      },
    };
    const job = observeOperation(observed, () => run(submission, settings, table, row)).finally(() => {
      table.close();
      running.delete(job);
    });
    running.add(job);
    return row.operation;
  }

  return {
    /** Accepts the request (or finds the one its retry key made) and starts it in this process. */
    async submit(submission: Submission): Promise<Operation> {
      if (!handlers[submission.kind]) throw new Error(`no handler for ${submission.kind}`);
      const admission = admit(submission);
      admissions.add(admission);
      try {
        return await admission;
      } finally {
        admissions.delete(admission);
      }
    },

    /** Takes no new work and waits for what runs, also for a request being admitted; a cache refresh still waiting is left to recovery. */
    async close(): Promise<void> {
      closing.abort();
      while (admissions.size > 0 || running.size > 0) await Promise.allSettled([...admissions, ...running]);
    },
  };
}

export type Executor = ReturnType<typeof createExecutor>;
