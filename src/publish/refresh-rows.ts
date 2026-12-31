// Running a publisher's due refresh rows (moved out of publish/index.ts): which cache a row goes to, the
// purge, its acknowledgement and audit, and finishing the operation once no final refresh is owed.
// App subscribers (contract §8.7, `after: 'caches'`) run only after the caches' final purges of their
// operation, and their runnable rows of one app are sent as one hook (max generation, merged paths).
import * as timings from '../observability/timings.js';
import { toldError } from '../observability/hidden-errors.js';
import type { InvalidationRow, PublishIntent, PublisherDatabase } from './db.js';
import { parseUrlList } from './db.js';
import { retryAfterMsOf } from './facts.js';
import type { HookRelease, PurgeRequest, Purger } from './purge-types.js';
import type { OperationId } from './records.js';

/** The target recorded for a purger's refresh rows (see Purger.target). */
export const purgerTarget = (purger: Purger): string => purger.target ?? purger.kind ?? 'custom';

/**
 * Rows recorded for the recording purger (the test fixture, no cache): resolved as not required when
 * another purger, or none, runs them (see processRows).
 */
export const NO_CACHE_TARGET = 'recording';

const APP_PREFIX = 'app ';
type TargetKind = 'app' | 'cloudflare' | 'other';

function kindOfTarget(target: string | null): TargetKind {
  if (target?.startsWith(APP_PREFIX)) return 'app';
  return target?.startsWith('cloudflare ') ? 'cloudflare' : 'other';
}

function kindOfMember(member: Purger): TargetKind {
  if (member.kind === 'app' || member.after === 'caches') return 'app';
  return member.kind === 'cloudflare' ? 'cloudflare' : 'other';
}

/** The live state of the site, as much of it as a hook needs. */
export interface LiveForHook {
  ref: { generation: number };
  srId: string;
  sr: { code_release: string };
  cr: { entries: Record<string, unknown> };
}

export interface RowRunnerOptions {
  db: PublisherDatabase;
  site: string;
  activePurger: Purger | null;
  settleDelayMs: number;
  nowMs: () => number;
  ts: () => string;
  loadLive: () => Promise<LiveForHook | null>;
}

export interface RowPass {
  processed: number;
  notRequired: number;
  held: number;
}

/** The publisher's caches and app subscribers: which one a row goes to, and when its final row is due. */
export function cacheMembers({
  activePurger,
  settleDelayMs,
}: Pick<RowRunnerOptions, 'activePurger' | 'settleDelayMs'>) {
  const activeMembers: readonly Purger[] = activePurger?.members ?? (activePurger ? [activePurger] : []);
  const hasSeveralCaches = activeMembers.length > 1;
  const hasCaches = activeMembers.some((member) => member.after !== 'caches');

  // The cache a row goes to: the one it names, else one of the same kind (an address can change). None:
  // the row waits. A refresh for one kind of cache is never discharged by purging another, and an app's
  // row only by that app (its id is its identity).
  function memberFor(target: string | null): Purger | null {
    const exact = activeMembers.find((member) => purgerTarget(member) === target);
    if (exact) return exact;
    const kind = kindOfTarget(target);
    if (kind === 'app') return null;
    return activeMembers.find((member) => kindOfMember(member) === kind) ?? null;
  }

  function isSinglePurge(target: string | null): boolean {
    if (!hasSeveralCaches) return activePurger?.singlePurge === true;
    return memberFor(target)?.singlePurge === true;
  }

  /** When a commit's final row for `target` is due: an app waits for the caches' settle delay too. */
  function finalDueAt(target: string | null, now: number): number {
    if (memberFor(target)?.after === 'caches') return hasCaches ? now + settleDelayMs : now;
    return isSinglePurge(target) ? now : now + settleDelayMs;
  }

  // Whether a pending row was recorded while no cache was configured: only rows recorded for the
  // recording purger, when the publisher now has another one (or none). Rows recorded before targets
  // existed (target NULL) are always treated as a real cache's refresh: their purge_log entries carry no
  // operation, so nothing proves which operation, if any, the recording purger handled (an extra purge
  // is safer than a stale page).
  function recordedWithoutCache(row: InvalidationRow): boolean {
    return row.target === NO_CACHE_TARGET && activePurger?.kind !== 'recording';
  }

  return { activeMembers, hasSeveralCaches, memberFor, isSinglePurge, finalDueAt, recordedWithoutCache };
}

// ---- app subscribers (contract §8.7) ----

/** An app's rows: what they wait for, which of them go together, and the hook request they send. */
export function appRows(options: RowRunnerOptions) {
  const { db, site, nowMs } = options;

  /** The caches' final rows an app row of the same operation still waits for. */
  const cachesOwed = (row: InvalidationRow): InvalidationRow[] =>
    db
      .invalidationsFor(row.operation_id)
      .filter((other) => other.phase === 'final' && other.state === 'pending' && kindOfTarget(other.target) !== 'app');

  // Not runnable yet: due again with the earliest cache row it waits for (no attempt is counted).
  function deferUntilCaches(row: InvalidationRow, owed: readonly InvalidationRow[]): void {
    const dueAt = Math.max(row.due_at, Math.min(...owed.map((other) => other.due_at)));
    db.raw.prepare('UPDATE invalidations SET due_at = ? WHERE id = ?').run(dueAt, row.id);
  }

  /** The runnable rows of the same app, sent with `row` as one hook (§8.7.4). */
  function appGroup(row: InvalidationRow): InvalidationRow[] {
    const now = nowMs();
    const others = db
      .pendingInvalidations()
      .filter((other) => other.target === row.target && other.id !== row.id && other.due_at <= now);
    return [row, ...others.filter((other) => cachesOwed(other).length === 0)];
  }

  /** `livePage`: the first page of live, the same for every row of a hook. */
  function releaseOf(operationId: OperationId, live: LiveForHook | null, livePage: string | null): HookRelease {
    const intent = db.loadIntentFacts(operationId);
    const kind = intent?.init ? 'init' : (intent?.kind ?? 'recovery_purge');
    const operation = { id: operationId, kind };
    const target = intent?.target;
    if (target)
      return {
        generation: target.generation,
        siteRelease: target.site_release,
        codeRelease: target.code_release,
        operation,
        livePage,
      };
    return {
      generation: live?.ref.generation ?? 0,
      siteRelease: live?.srId ?? null,
      codeRelease: live?.sr.code_release ?? null,
      operation,
      livePage,
    };
  }

  async function hookRequest(group: readonly InvalidationRow[]): Promise<PurgeRequest> {
    const live = await options.loadLive();
    const livePage = live ? (Object.keys(live.cr.entries).sort()[0] ?? null) : null;
    const releases = group.map((row) => releaseOf(row.operation_id, live, livePage));
    const newest = releases.reduce((a, b) => (b.generation > a.generation ? b : a));
    const urls = [...new Set(group.flatMap((row) => parseUrlList(row.urls)))].sort();
    const allHtml = group.some((row) => row.all_html === 1);
    const allMutable = group.some((row) => row.all_mutable === 1);
    return { site, urls, allHtml, phase: 'final', ...(allMutable ? { allMutable } : {}), release: newest };
  }

  return { cachesOwed, deferUntilCaches, appGroup, hookRequest };
}

// ---- every row ----

/** A row's purge request, its retry, its acknowledgement and audit, and an operation owing no refresh. */
export function rowAcks({ db, site, nowMs, ts }: RowRunnerOptions) {
  function requestOf(row: InvalidationRow): PurgeRequest {
    const urls = parseUrlList(row.urls);
    return {
      site,
      urls,
      allHtml: row.all_html === 1,
      phase: row.phase,
      ...(row.all_mutable === 1 ? { allMutable: true } : {}),
    };
  }

  function retry(rows: readonly InvalidationRow[], error: unknown): void {
    for (const row of rows) {
      const backoff = Math.max(Math.min(60000, 1000 * 2 ** row.attempts), retryAfterMsOf(error));
      db.retryInvalidation(row.id, nowMs() + backoff, toldError(error));
    }
  }

  /** The intent of an operation that waits for its refreshes; null: it waits for none (any more). */
  const waitingIntent = (operationId: OperationId): PublishIntent | null =>
    db.operationState(operationId) === 'invalidation_pending' ? db.loadIntent(operationId) : null;

  // Once no final refresh of the operation is owed (any cache or app), it is done.
  function finishIfSettled(row: InvalidationRow, at: string): void {
    if (row.phase !== 'final') return;
    db.skipPendingInvalidations(row.operation_id, row.target);
    const isAnotherOwed = db
      .invalidationsFor(row.operation_id)
      .some((other) => other.phase === 'final' && other.state === 'pending');
    const intent = isAnotherOwed ? null : waitingIntent(row.operation_id);
    if (!intent) return;
    // commit() always records the invalidation before invalidation_pending.
    const previous = intent.invalidation;
    if (previous) intent.invalidation = { ...previous, state: 'acknowledged', attempts: (previous.attempts ?? 0) + 1 };
    db.saveIntent(intent, at, 'done');
  }

  function acknowledge(rows: readonly InvalidationRow[], member: Purger): void {
    db.transaction(() => {
      const at = ts();
      for (const row of rows) {
        db.ackInvalidation(row.id, at);
        // Audit: what was purged, for which operation, through which cache (no credentials).
        const { urls, allHtml, allMutable } = requestOf(row);
        const purger = member.kind ?? 'custom';
        const entry = { site, urls, allHtml, allMutable: allMutable === true, phase: row.phase, at };
        db.logPurge({
          ...entry,
          operationId: row.operation_id,
          invalidationId: row.id,
          purger,
          target: purgerTarget(member),
        });
        finishIfSettled(row, at);
      }
    });
  }

  // The operation's refresh is not required: its pending rows are resolved without a purge and, if it
  // waits for them, it is done.
  function resolveNotRequired(operationId: OperationId): number {
    return db.transaction(() => {
      const at = ts();
      const resolved = db.resolvePendingNotRequired(operationId, at);
      const intent = waitingIntent(operationId);
      if (intent) {
        const previous = intent.invalidation;
        if (previous) intent.invalidation = { ...previous, state: 'not_required' };
        db.saveIntent(intent, at, 'done', 'cache refresh not required: recorded while no cache was configured');
      }
      return resolved;
    });
  }

  return { requestOf, retry, acknowledge, resolveNotRequired };
}

export function createRowRunner(options: RowRunnerOptions) {
  const { activePurger } = options;
  const members = cacheMembers(options);
  const { memberFor, recordedWithoutCache } = members;
  const { cachesOwed, deferUntilCaches, appGroup, hookRequest } = appRows(options);
  const { requestOf, retry, acknowledge, resolveNotRequired } = rowAcks(options);

  /** The rows one purge or hook discharges, and its request; null: not runnable yet. */
  async function workOf(row: InvalidationRow, member: Purger) {
    if (kindOfMember(member) !== 'app') return { rows: [row], request: requestOf(row) };
    if (member.after !== 'caches') return { rows: [row], request: await hookRequest([row]) };
    const owed = cachesOwed(row);
    if (owed.length > 0) {
      deferUntilCaches(row, owed);
      return null;
    }
    const rows = appGroup(row);
    return { rows, request: await hookRequest(rows) };
  }

  async function processRows(rows: readonly InvalidationRow[]): Promise<RowPass> {
    const pass: RowPass = { processed: 0, notRequired: 0, held: 0 };
    const resolvedOps = new Set<string>();
    const handled = new Set<number>();
    // Caches first: an app's row of this pass may then find its caches acknowledged and merge.
    const isAppRow = (row: InvalidationRow) => kindOfTarget(row.target) === 'app';
    for (const row of [...rows.filter((row) => !isAppRow(row)), ...rows.filter(isAppRow)]) {
      if (resolvedOps.has(row.operation_id) || handled.has(row.id)) continue;
      if (recordedWithoutCache(row)) {
        resolvedOps.add(row.operation_id);
        pass.notRequired += resolveNotRequired(row.operation_id);
        continue;
      }
      // A real cache's refresh while no cache is configured, or for a cache no longer configured: kept
      // pending (never acknowledged without a purge); it runs once that cache is configured again.
      const member = activePurger === null ? null : memberFor(row.target);
      if (!member) {
        pass.held++;
        continue;
      }
      // Reading the live state for a hook can fail like the purge: the row is retried.
      const work = await workOf(row, member).catch((error: unknown) => {
        retry([row], error);
        return null;
      });
      if (work === null) continue;
      for (const done of work.rows) handled.add(done.id);
      try {
        // Opt-in timings: the purge round trip per phase (immediate / final), measured only.
        const phase = `cache.purge.${row.phase === 'final' ? 'final' : 'immediate'}`;
        await timings.phase(phase, () => member.purge(work.request));
        timings.count('cache.purges');
      } catch (error) {
        retry(work.rows, error);
        continue;
      }
      pass.processed += work.rows.length;
      acknowledge(work.rows, member);
    }
    return pass;
  }

  return { ...members, processRows };
}
