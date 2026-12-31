// Removes the lists of a site's old operations (`foliwake operation gc --apply`), after a person has seen what goes and
// said yes. First the approval is written, for exactly the setting that was shown. Then batch after batch: each takes
// the site's state lease without waiting, holds the setting still (policy.ts), and is one transaction, in which the
// approval, the setting and the rows are looked at again (batch.ts). Between two batches everything is given back, so
// that others get their turn. The operations stay; `updated_at` and `finished_at` do not change.
//
// It may stop at any point, also when its process is killed: what was committed is in the journal, and a new run goes
// on with the rest.
import type { DatabaseSync } from 'node:sqlite';

import { openOperationTable } from '../../core/operations/table.js';
import { openDatabase } from '../../publish/db.js';
import { FileLockBusy } from '../../shared/file-lock.js';
import { sleep } from '../../shared/sleep.js';
import { rollBack } from '../../shared/sqlite-transaction.js';
import { isBusy } from '../../shared/sqlite-wal.js';
import { type StateLock, StateLockedError, createStateLock } from '../../shared/state-lock.js';
import type { Site } from '../../sites/config.js';
import { FOREVER } from '../../sources/snapshot-retention.js';
import { BATCH_LIMITS, type BatchLimits, removeBatch } from './batch.js';
import { type StateFolder, readStateFolder } from './folder.js';
import { withPolicy } from './policy.js';
import {
  type Counts,
  type Ending,
  beginCleaning,
  endCleaning,
  makeCleaningTables,
  readApproval,
  writeApproval,
} from './records.js';
import type { KeepDays } from './retention.js';
import type { Blocker } from './rule.js';
import { type KnownRows, readFacts } from './scan.js';
import { type SiteDetailReport, blockedBy, cutOffOf } from './site-report.js';

/** How long one statement waits for another process; the work is given back then, and tried again. */
const STATEMENT_WAIT_MS = 200;
const RETRY_EVERY_MS = 250;

/** `batch`: also the last one, which finds nothing more and ends the journal's row. */
export type CommitName = 'approval' | 'batch';

export type Removed = Counts & { bytes: number; batches: number };

export interface CleaningRequest {
  site: Site;
  /** What the person saw and said yes to. */
  shown: Pick<SiteDetailReport, 'keepDays' | 'scannedAt'>;
  /** Who said yes. */
  by: string;
  /** Ends the run after the batch that is being done. */
  signal?: AbortSignal;
  limits?: BatchLimits;
  /** The time for others between two batches. */
  pauseMs?: number;
  /** How long the run waits for a busy site, each time, before it gives up. */
  patienceMs?: number;
  /** For tests: called right before and right after each commit. */
  onCommit?: (name: CommitName, when: 'before' | 'after') => void;
}

export interface CleaningResult {
  /** What this run approved; null: it ended before that. */
  approved: KeepDays | null;
  ended: Ending;
  /** Why it ended, when that was not that everything is done. */
  reason: string | null;
  blocked: SiteDetailReport['blocked'];
  removed: Removed;
}

/** Ends the run: nothing of the transaction it is thrown in is kept. */
class Stop extends Error {
  constructor(
    readonly ended: Ending,
    message: string,
    readonly blockers: readonly Blocker[] = [],
  ) {
    super(message);
  }
}

const isHeld = (error: unknown): boolean =>
  error instanceof StateLockedError || error instanceof FileLockBusy || isBusy(error);

interface Run {
  request: CleaningRequest;
  db: DatabaseSync;
  lock: StateLock;
  known: KnownRows;
  close(): void;
}

function inCommit<T>({ db, request }: Run, name: CommitName, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    request.onCommit?.(name, 'before');
    db.exec('COMMIT');
    request.onCommit?.(name, 'after');
    return result;
  } catch (error) {
    rollBack(db);
    throw error;
  }
}

/** A changed setting is not what the person saw: what it would remove was not shown. */
function refuseOtherSetting({ request }: Run, keepDays: KeepDays): void {
  const shown = request.shown.keepDays.value;
  if (keepDays === shown) return;
  throw new Stop('setting-changed', `the setting keepDays is ${keepDays} now, not ${shown} as it was shown`);
}

/** `work` with everything held that it depends on: done at once, or refused when somebody else is at work. */
async function holding<T>(run: Run, name: CommitName, work: (folder: StateFolder) => T): Promise<T> {
  const { site } = run.request;
  return run.lock.run('operation gc', async () => {
    const folder = await readStateFolder(site); // changed only under the lease
    return withPolicy(site, (keepDays) =>
      inCommit(run, name, () => {
        refuseOtherSetting(run, keepDays);
        return work(folder);
      }),
    );
  });
}

/** The same, tried again while the site is busy. */
async function patiently<T>(request: CleaningRequest, attempt: () => Promise<T>): Promise<T> {
  const { signal, patienceMs = 30_000 } = request;
  const end = performance.now() + patienceMs;
  for (;;) {
    if (signal?.aborted) throw new Stop('stopped', 'it was stopped');
    try {
      return await attempt();
    } catch (error) {
      if (!isHeld(error)) throw error;
      if (performance.now() >= end) throw new Stop('busy', `the site is busy (${(error as Error).message})`);
      await sleep(RETRY_EVERY_MS, signal);
    }
  }
}

const blockedNow = (blockers: readonly Blocker[]): Stop =>
  new Stop('blocked', 'something blocks the site now', blockers);

const nowText = (): string => new Date().toISOString();

/** Writes the approval; the ID of the run in the journal, or null when `forever` was approved: then nothing goes. */
function approve(run: Run): Promise<string | null> {
  const { site, shown, by } = run.request;
  const { value: keepDays } = shown.keepDays;
  return patiently(run.request, () =>
    holding(run, 'approval', (folder) => {
      const blockers = folder.blockersWith([]); // an approval must not reach the database of another site
      if (blockers.length > 0) throw blockedNow(blockers);
      const at = nowText();
      makeCleaningTables(run.db);
      writeApproval(run.db, site.id, { keepDays, by, at });
      const cutOff = cutOffOf(new Date(shown.scannedAt), keepDays);
      if (keepDays === FOREVER || cutOff === null) return null;
      return beginCleaning(run.db, { site: site.id, keepDays, cutOff, by, at });
    }),
  );
}

function refuseOtherApproval({ db, request }: Run): void {
  if (readApproval(db, request.site.id)?.keepDays === request.shown.keepDays.value) return;
  throw new Stop('approval-changed', 'another time was approved for this site meanwhile');
}

/** What one batch removed; null: all is done, and the journal says so. */
function oneBatch(run: Run, id: string, keepDays: number): Promise<(Counts & { bytes: number }) | null> {
  const { db, known, request } = run;
  const { site, shown, limits = BATCH_LIMITS } = request;
  const rule = { keepDays, now: Date.parse(shown.scannedAt) };
  return holding(run, 'batch', (folder) => {
    refuseOtherApproval(run);
    const at = nowText();
    const scanned = { id: site.id, mayHaveOtherNames: folder.mayHaveOtherNames };
    const outcome = removeBatch({ db, site: scanned, folder, rule, known, limits, run: id, at });
    if ('blockers' in outcome) throw blockedNow(outcome.blockers);
    const { removed } = outcome;
    if (removed.previews + removed.publications + removed.syncs > 0) return removed;
    endCleaning(db, id, 'done', at);
    return null;
  });
}

function add(total: Removed, removed: Counts & { bytes: number }): void {
  total.previews += removed.previews;
  total.publications += removed.publications;
  total.syncs += removed.syncs;
  total.bytes += removed.bytes;
  total.batches += 1;
}

/**
 * Reads every row once in a transaction that keeps nobody from writing. The first batch would otherwise do it while it
 * holds the database, for seconds when that is large; a batch now reads only what has changed.
 */
async function readAhead({ db, known, request: { site } }: Run): Promise<void> {
  const { mayHaveOtherNames } = await readStateFolder(site);
  db.exec('BEGIN');
  try {
    readFacts(db, { id: site.id, mayHaveOtherNames }, known);
  } finally {
    rollBack(db);
  }
}

async function removeAll(run: Run, id: string, total: Removed): Promise<void> {
  const { pauseMs = 100, signal, shown } = run.request;
  const keepDays = shown.keepDays.value;
  if (keepDays === FOREVER) return;
  await patiently(run.request, () => readAhead(run));
  for (;;) {
    const removed = await patiently(run.request, () => oneBatch(run, id, keepDays));
    if (removed === null) return;
    add(total, removed);
    await sleep(pauseMs, signal);
  }
}

/** The connection of the run. Opening adds the columns and tables that an older version does not have. */
async function openRun(request: CleaningRequest): Promise<Run> {
  const { dbPath } = request.site;
  const database = openDatabase(dbPath);
  try {
    (await openOperationTable(dbPath)).close();
    const db = database.raw;
    const lock = createStateLock(db, { waitMs: 0, label: 'operation gc' });
    db.exec(`PRAGMA busy_timeout = ${STATEMENT_WAIT_MS}`);
    return { request, db, lock, known: new Map(), close: () => database.close() };
  } catch (error) {
    database.close();
    throw error;
  }
}

/** Notes why the run ended, where that can still be written: the journal is true without it. */
function noteEnding(run: Run | null, id: string | null, ended: Ending): void {
  if (run === null || id === null) return;
  try {
    endCleaning(run.db, id, ended, nowText());
  } catch {
    // A full disk, or a database that somebody holds: the run stays without an end.
  }
}

/** Does not throw: whatever ends the run early, a busy or damaged database or a full disk, is in the result. */
export async function cleanSite(request: CleaningRequest): Promise<CleaningResult> {
  const removed: Removed = { previews: 0, publications: 0, syncs: 0, bytes: 0, batches: 0 };
  let run: Run | null = null;
  let id: string | null = null;
  let approved: KeepDays | null = null;
  try {
    run = await patiently(request, () => openRun(request));
    id = await approve(run);
    approved = request.shown.keepDays.value;
    if (id !== null) await removeAll(run, id, removed);
    return { approved, ended: 'done', reason: null, blocked: null, removed };
  } catch (error) {
    const stop = error instanceof Stop ? error : new Stop('failed', (error as Error).message);
    noteEnding(run, id, stop.ended);
    return { approved, ended: stop.ended, reason: stop.message, blocked: blockedBy(stop.blockers), removed };
  } finally {
    run?.close();
  }
}
