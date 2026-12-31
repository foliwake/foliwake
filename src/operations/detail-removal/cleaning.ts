// Removes the lists of a site's old operations: for `foliwake operation gc --apply`, after a person has seen what goes
// and said yes, and for the server by itself (look-after.ts), by what was approved before. First a person's approval is
// written, for exactly the setting that was shown. Then batch after batch: each takes
// the site's state lease without waiting, holds the setting still (policy.ts), and is one transaction, in which the
// approval, the setting and the rows are looked at again (batch.ts). Between two batches everything is given back, so
// that others get their turn. The operations stay; `updated_at` and `finished_at` do not change.
//
// It may stop at any point, also when its process is killed: what was committed is in the journal, and a new run goes
// on with the rest.
import os from 'node:os';
import type { DatabaseSync } from 'node:sqlite';

import { openOperationTable } from '../../core/operations/table.js';
import { openDatabase } from '../../publish/db.js';
import { FileLockBusy } from '../../shared/file-lock.js';
import { sleep } from '../../shared/sleep.js';
import { rollBack } from '../../shared/sqlite-transaction.js';
import { isBusy } from '../../shared/sqlite-wal.js';
import {
  type LeaseHolder,
  type StateLock,
  StateLockedError,
  createStateLock,
  readStateLock,
} from '../../shared/state-lock.js';
import type { Site } from '../../sites/config.js';
import { FOREVER } from '../../sources/snapshot-retention.js';
import { BATCH_LIMITS, type BatchLimits, type Candidate, removeBatch } from './batch.js';
import { type StateFolder, readStateFolder } from './folder.js';
import { KnownRows } from './known-rows.js';
import { isClockSteady } from './looks.js';
import { withPolicy } from './policy.js';
import {
  type Approval,
  type Counts,
  type Ending,
  automaticKeepDays,
  beginCleaning,
  endCleaning,
  makeCleaningTables,
  readApproval,
  writeApproval,
} from './records.js';
import type { KeepDays } from './retention.js';
import type { Blocker } from './rule.js';
import { type SiteDetailReport, blockedBy, cutOffOf } from './site-report.js';
import { signOfOthers } from './write-ahead.js';

/** How long one statement waits for another process; the work is given back then, and tried again. */
const STATEMENT_WAIT_MS = 200;
const RETRY_EVERY_MS = 250;

/**
 * `approval`: the first one, also of a run by itself. `batch`: also the last one, which finds nothing more and ends the
 * journal's row.
 */
export type CommitName = 'approval' | 'batch';

export type Removed = Counts & { bytes: number; batches: number };

export interface CleaningRequest {
  site: Site;
  /** What the person saw and said yes to; of a run by itself, what the look at the site found. */
  shown: Pick<SiteDetailReport, 'keepDays' | 'scannedAt' | 'approval'>;
  /** The operations that were counted as removable then: nothing else loses its lists. */
  candidates: readonly Candidate[];
  /** Who said yes, or who runs by itself. */
  by: string;
  /**
   * Only of a run that nobody was asked about: how long lists stay by the setting and the approval that were found
   * (automaticKeepDays). It approves nothing, and ends when either of the two is not as it was.
   */
  automaticKeepDays?: number;
  /** The time of a run by itself: each batch checks that the clock has gone on steadily until then (looks.ts). */
  clock?: () => Date;
  /** Set when the person keeps everything whatever the setting says: that is approved, and nothing goes. */
  approves?: typeof FOREVER;
  /**
   * Whether whoever said yes may still decide. It is asked as the last thing before the approval is written, with the
   * site held; anything but a clear yes writes nothing.
   */
  mayApprove?: () => Promise<boolean>;
  /** Ends the run after the batch that is being done. */
  signal?: AbortSignal;
  limits?: BatchLimits;
  /** The time for others between two batches. */
  pauseMs?: number;
  /** How long the run waits for a busy site, each time, before it gives up. */
  patienceMs?: number;
  /** Called right before and right after each commit. */
  onCommit?: (name: CommitName, when: 'before' | 'after') => void;
}

export interface CleaningResult {
  /** What this run approved; null: it ended before that, or nobody was asked. */
  approved: KeepDays | null;
  ended: Ending;
  /** Why it ended, when that was not that everything is done. */
  reason: string | null;
  blocked: SiteDetailReport['blocked'];
  /** The site is locked by a process of another host name: it may be gone, and then only a person can free the site. */
  isLockForeign: boolean;
  removed: Removed;
}

/** The lock of a process of another host name, as a restored backup can have it: nobody here can tell if it lives. */
const isForeign = ({ host }: LeaseHolder): boolean => host !== os.hostname();
const isForeignLock = (error: unknown): boolean => error instanceof StateLockedError && isForeign(error.holder);

const holderText = ({ command, pid, host, acquired_at: since }: LeaseHolder): string =>
  `${command ?? 'another command'} works on it since ${since}, process ${pid} on ${host}`;

/** Who holds the site from another host name, in words; null: nobody. It only reads. */
export function foreignHolder(db: DatabaseSync): string | null {
  const holder = readStateLock(db);
  return holder !== null && isForeign(holder) ? `the site is busy: ${holderText(holder)}` : null;
}

/** Ends the run: nothing of the transaction it is thrown in is kept, but for a ClockStop. */
class Stop extends Error {
  constructor(
    readonly ended: Ending,
    message: string,
    readonly blockers: readonly Blocker[] = [],
    readonly isLockForeign = false,
  ) {
    super(message);
  }
}

/** The clock broke its period. Its transaction has nothing but the note of that, which is kept. */
class ClockStop extends Stop {
  constructor() {
    super('clock-changed', 'the clock of the server was changed, or its steady time began again');
  }
}

/** Who keeps the site busy, when that is what `error` says; else null. */
function holderOf(error: unknown): string | null {
  if (error instanceof StateLockedError) return holderText(error.holder);
  if (error instanceof FileLockBusy) return 'its configuration is being changed';
  return isBusy(error) ? 'another process writes to its database' : null;
}

interface Run {
  request: CleaningRequest;
  db: DatabaseSync;
  lock: StateLock;
  known: KnownRows;
  /** Those of the request that still have their lists. */
  candidates: Set<Candidate>;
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
    if (error instanceof ClockStop) db.exec('COMMIT');
    else rollBack(db);
    throw error;
  }
}

/** A changed setting is not what the person saw: what it would remove was not shown. */
function refuseOtherSetting({ request }: Run, keepDays: KeepDays): void {
  const shown = request.shown.keepDays.value;
  if (keepDays === shown) return;
  throw new Stop('setting-changed', `the setting keepDays is ${keepDays} now, not ${shown} as it was shown`);
}

/** Reading a long history and waiting for the site takes time, in which an account can lose its right. */
async function refuseWithoutRight({ request: { mayApprove, signal } }: Run): Promise<void> {
  if (mayApprove === undefined || (await mayApprove())) return;
  if (signal?.aborted) throw new Stop('stopped', 'it was stopped');
  throw new Stop('not-allowed', 'the account may not decide about this site any more');
}

/** `work` with everything held that it depends on: done at once, or refused when somebody else is at work. */
async function holding<T>(run: Run, name: CommitName, work: (folder: StateFolder) => T): Promise<T> {
  const { site } = run.request;
  return run.lock.run('operation gc', async () => {
    const folder = await readStateFolder(site); // changed only under the lease
    if (name === 'approval') await refuseWithoutRight(run);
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
      const holder = holderOf(error);
      if (holder === null) throw error;
      if (performance.now() >= end) {
        throw new Stop('busy', `the site is busy: ${holder}`, [], isForeignLock(error));
      }
      await sleep(RETRY_EVERY_MS, signal);
    }
  }
}

const blockedNow = (blockers: readonly Blocker[]): Stop =>
  new Stop('blocked', 'something blocks the site now', blockers);

const nowText = (): string => new Date().toISOString();

/** How long the lists stay in this run, and what a person's yes approves. */
const ruleOf = ({ automaticKeepDays: days, approves, shown }: CleaningRequest): KeepDays =>
  days ?? approves ?? shown.keepDays.value;

const hasPublications = (db: DatabaseSync): boolean =>
  db.prepare('SELECT 1 FROM operations LIMIT 1').get() !== undefined;

const isSameDecision = (a: Approval | null, b: Approval | null): boolean =>
  a?.keepDays === b?.keepDays && a?.by === b?.by && a?.at === b?.at;

/** What was decided since the person looked is not overwritten, unless it is the same. */
function refuseOtherDecision({ db, request }: Run): void {
  const { site, shown } = request;
  const now = readApproval(db, site.id);
  if (now?.keepDays === ruleOf(request) || isSameDecision(now, shown.approval)) return;
  throw new Stop('approval-changed', 'somebody else decided about this site since it was shown');
}

/** Whether the approval as it is now allows the run. */
function isStillApproved({ db, request }: Run): boolean {
  const { site, shown, automaticKeepDays: days } = request;
  const approval = readApproval(db, site.id);
  if (days === undefined) return approval?.keepDays === ruleOf(request);
  return automaticKeepDays(approval, shown.keepDays.value) === days;
}

/** A person was shown the time and said yes to it; without one, the clock has to prove itself in every batch. */
function refuseUnsteadyClock({ db, request }: Run): void {
  const { site, automaticKeepDays: days, clock = () => new Date() } = request;
  if (days === undefined || isClockSteady(db, site.id, clock())) return;
  throw new ClockStop();
}

/** The first thing in a transaction: a break of the clock is kept with nothing else. */
function refuseOtherApproval(run: Run): void {
  if (!isStillApproved(run)) throw new Stop('approval-changed', 'somebody else decided about this site meanwhile');
  refuseUnsteadyClock(run);
}

/** Writes the approval of a person; a run by itself needs the one that is there. */
function settleApproval(run: Run, at: string): void {
  const { site, by, automaticKeepDays: days } = run.request;
  if (days !== undefined) return refuseOtherApproval(run);
  refuseOtherDecision(run);
  makeCleaningTables(run.db);
  writeApproval(run.db, site.id, { keepDays: ruleOf(run.request), by, at });
}

/** A yes is never written into a database that has operations of another site. A run by itself writes none. */
async function refuseOthersDatabase({ site, automaticKeepDays: days }: CleaningRequest): Promise<void> {
  const sign = days === undefined ? await signOfOthers(site) : null;
  if (sign !== null) throw blockedNow([sign]);
}

/** Settles the approval; the ID of the run in the journal, or null when `forever` was approved: then nothing goes. */
function begin(run: Run): Promise<string | null> {
  const { site, shown, by } = run.request;
  const keepDays = ruleOf(run.request);
  return patiently(run.request, () =>
    holding(run, 'approval', (folder) => {
      const blockers = folder.blockersWith(hasPublications(run.db)); // nor an approval in another site's database
      if (blockers.length > 0) throw blockedNow(blockers);
      const at = nowText();
      settleApproval(run, at);
      const cutOff = cutOffOf(new Date(shown.scannedAt), keepDays);
      if (keepDays === FOREVER || cutOff === null) return null;
      return beginCleaning(run.db, { site: site.id, keepDays, cutOff, by, at });
    }),
  );
}

/** What one batch removed; null: all is done, and the journal says so. */
async function oneBatch(run: Run, id: string, keepDays: number): Promise<(Counts & { bytes: number }) | null> {
  const { db, known, candidates, request } = run;
  const { site, shown, limits = BATCH_LIMITS } = request;
  const rule = { keepDays, now: Date.parse(shown.scannedAt) };
  const done = await holding(run, 'batch', (folder) => {
    refuseOtherApproval(run);
    const at = nowText();
    const scanned = { id: site.id, mayHaveOtherNames: folder.mayHaveOtherNames };
    const outcome = removeBatch({ db, site: scanned, folder, rule, known, candidates, limits, run: id, at });
    if ('blockers' in outcome) throw blockedNow(outcome.blockers);
    if (outcome.taken.length === 0) endCleaning(db, id, 'done', at);
    return outcome;
  });
  for (const candidate of done.taken) candidates.delete(candidate);
  return done.taken.length > 0 ? done.removed : null;
}

function add(total: Removed, removed: Counts & { bytes: number }): void {
  total.previews += removed.previews;
  total.publications += removed.publications;
  total.syncs += removed.syncs;
  total.bytes += removed.bytes;
  total.batches += 1;
}

/**
 * Reads what has changed, at first every row, in a transaction that keeps nobody from writing. The batch after it then
 * has little to read while it holds the database.
 */
async function readAhead({ db, known, request: { site } }: Run): Promise<void> {
  const { mayHaveOtherNames } = await readStateFolder(site);
  db.exec('BEGIN');
  try {
    known.factsNow({ id: site.id, mayHaveOtherNames });
    db.exec('COMMIT');
  } catch (error) {
    rollBack(db);
    throw error;
  }
}

async function removeAll(run: Run, id: string, total: Removed): Promise<void> {
  const { pauseMs = 100, signal } = run.request;
  const keepDays = ruleOf(run.request);
  if (keepDays === FOREVER) return;
  for (;;) {
    await patiently(run.request, () => readAhead(run));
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
    const candidates = new Set(request.candidates);
    return { request, db, lock, known: new KnownRows(db), candidates, close: () => database.close() };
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
    await patiently(request, () => refuseOthersDatabase(request));
    id = await begin(run);
    if (request.automaticKeepDays === undefined) approved = ruleOf(request);
    if (id !== null) await removeAll(run, id, removed);
    return { approved, ended: 'done', reason: null, blocked: null, isLockForeign: false, removed };
  } catch (error) {
    const stop = error instanceof Stop ? error : new Stop('failed', (error as Error).message);
    noteEnding(run, id, stop.ended);
    const { ended, message: reason, isLockForeign } = stop;
    return { approved, ended, reason, blocked: blockedBy(stop.blockers), isLockForeign, removed };
  } finally {
    run?.close();
  }
}
