// One look of the server at a site, which nobody asked for: it notes that it was there (looks.ts), and removes the
// lists that are old enough, when a person has approved that for the site. It uses the same engine as
// `foliwake operation gc --apply` (cleaning.ts), and goes by the longer time of the approval and the setting. Without
// an approval it only counts.
//
// Others come first. It gives up at once when somebody works on the site, and is tried again later.
import { DatabaseSync } from 'node:sqlite';

import type { Site } from '../../sites/config.js';
import { isBusy } from '../../shared/sqlite-wal.js';
import { type CleaningResult, type Removed, cleanSite, foreignHolder } from './cleaning.js';
import { doesExist } from './folder.js';
import { type LookNote, type Observation, noteResult, noteSeen, openForNotes } from './looks.js';
import type { Blocker } from './rule.js';
import { type InspectedSite, type SiteDetailReport, inspectSite } from './site-report.js';
import { mayBeOthers, readyToRead } from './write-ahead.js';

/** Who removes, in the journal. */
const BY = 'server';
/** So often may the seven days begin again before the owner is told that nothing goes by itself. */
const RESTARTS_IN_SILENCE = 2;
/** Between two batches: a publication that waits for the site looks for its turn far more often. */
const PAUSE_MS = 1000;

/**
 * `empty`: the site has no state database yet. `good`: nothing was in the way. `changed`: the setting, the approval
 * or the clock was changed meanwhile. `stopped`: the server ends. `held`: approved
 * lists are due, but the steady time of the clock begins again and again.
 */
export type LookResult = 'empty' | 'good' | 'blocked' | 'busy' | 'changed' | 'stopped' | 'failed' | 'held';

export interface Look {
  site: string;
  at: string;
  result: LookResult;
  /** Why it is not good; null when it is, or when `result` says it. */
  reason: string | null;
  blocker: Blocker | null;
  /** What went, also when the look failed after it; null: nothing was to go, or nothing may yet. */
  removed: Removed | null;
  /** The site is locked by a process of another host name: only a person can tell whether it is gone. */
  isLockForeign: boolean;
}

export interface LookRequest {
  site: Site;
  /** Ends it after the batch that is being done. */
  signal?: AbortSignal;
  now?: () => Date;
  pauseMs?: number;
}

type Outcome = Pick<Look, 'result' | 'reason' | 'blocker' | 'removed' | 'isLockForeign'>;

const outcome = (result: LookResult, more: Partial<Outcome> = {}): Outcome => ({
  result,
  reason: null,
  blocker: null,
  removed: null,
  isLockForeign: false,
  ...more,
});

const blockedBy = (blocked: SiteDetailReport['blocked'], removed: Removed | null = null): Outcome => {
  const blocker = blocked?.first[0] ?? null;
  return outcome('blocked', { blocker, reason: blocker?.detail ?? null, removed });
};

const RESULTS: Record<CleaningResult['ended'], LookResult> = {
  done: 'good',
  stopped: 'stopped',
  busy: 'busy',
  blocked: 'blocked',
  'setting-changed': 'changed',
  'approval-changed': 'changed',
  'clock-changed': 'changed',
  failed: 'failed',
};

/** Lists are due, and the clock has not gone on for long enough: that is as it should be, but not for ever. */
function waitingFor({ restarts }: Observation, site: string): Outcome {
  if (restarts === null || restarts.count <= RESTARTS_IN_SILENCE) return outcome('good');
  const reason =
    `the seven days for which the clock has to go on steadily began again and again, the last time because ` +
    `${restarts.reason}. To remove what is due, run \`foliwake operation gc --site ${site} --apply\``;
  return outcome('held', { reason });
}

/** Removes what may go now. Nothing is written when that is nothing: a journal of empty runs would only grow. */
async function clean(request: LookRequest, found: InspectedSite, seen: Observation): Promise<Outcome> {
  const { site, signal, now: clock = () => new Date(), pauseMs = PAUSE_MS } = request;
  const { report: shown, automatic } = found;
  if (automatic === null || automatic.candidates.length === 0) return outcome('good');
  if (!seen.isSettled) return waitingFor(seen, site.id);
  const { candidates, keepDays: automaticKeepDays } = automatic;
  const stop = signal === undefined ? {} : { signal };
  const run = { site, shown, candidates, automaticKeepDays, clock, by: BY, pauseMs, patienceMs: 0, ...stop };
  const { ended, reason, blocked, removed, isLockForeign } = await cleanSite(run);
  if (ended === 'blocked') return blockedBy(blocked, removed);
  return outcome(RESULTS[ended], { reason, removed, isLockForeign });
}

/** What the setting would let go, without what has just gone: the setting is never longer than the time of the run. */
function dueAfter({ removable }: SiteDetailReport, removed: Removed | null): LookNote['due'] {
  const due = { operations: 0, bytes: 0 };
  for (const { operations, bytes } of Object.values(removable)) {
    due.operations += operations;
    due.bytes += bytes;
  }
  if (removed === null) return due;
  const gone = removed.previews + removed.publications + removed.syncs;
  return { operations: Math.max(0, due.operations - gone), bytes: Math.max(0, due.bytes - removed.bytes) };
}

/** What the table keeps of the look; null: it says nothing of the site. A run that removed something got its turn. */
function noteOf(
  { result, reason, blocker, removed, isLockForeign }: Outcome,
  report: SiteDetailReport,
): Omit<LookNote, 'isSettled'> | null {
  if (result === 'stopped' || result === 'changed' || result === 'empty') return null;
  const due = dueAfter(report, removed);
  const hadItsTurn = result === 'busy' && !isLockForeign && (removed?.batches ?? 0) > 0;
  if (result === 'good' || hadItsTurn) return { problem: null, due };
  return { problem: { kind: isLockForeign ? 'locked' : result, reason: reason ?? result, blocker }, due };
}

const failureOf = (error: unknown): Partial<Outcome> & { result: LookResult } => ({
  result: isBusy(error) ? 'busy' : 'failed',
  reason: (error as Error).message,
});

/** Notes the outcome. When that fails, the look is not good, but what it removed is gone all the same. */
function noted(db: DatabaseSync, { look, isSettled }: Observation, done: Outcome, report: SiteDetailReport): Outcome {
  const note = noteOf(done, report);
  if (note === null) return done;
  try {
    noteResult(db, report.site, look, { ...note, isSettled });
    return done;
  } catch (error) {
    return done.result === 'good' ? { ...done, ...failureOf(error) } : done;
  }
}

/** A lock from elsewhere stands in the way of everybody, also when nothing is due: it is told before all else. */
async function workOn(
  request: LookRequest,
  found: InspectedSite,
  seen: Observation,
  db: DatabaseSync,
): Promise<Outcome> {
  const { blocked } = found.report;
  const holder = foreignHolder(db);
  if (holder !== null) {
    return outcome('busy', { reason: holder, blocker: blocked?.first[0] ?? null, isLockForeign: true });
  }
  return blocked === null ? clean(request, found, seen) : blockedBy(blocked);
}

async function lookWithNotes(request: LookRequest, found: InspectedSite): Promise<Outcome> {
  const { site, now = () => new Date() } = request;
  const db = openForNotes(site.dbPath);
  if (db === null) return outcome('empty');
  try {
    const seen = noteSeen(db, site.id, found.report.scannedAt, now);
    const done = await workOn(request, found, seen, db);
    return noted(db, seen, done, found.report);
  } finally {
    db.close();
  }
}

/**
 * Adds who holds the site from another host name, when the look has to end before it may write anything. It only
 * reads. What cannot be read has been told by the look.
 */
function withHolder({ dbPath }: Site, done: Outcome): Outcome {
  if (!doesExist(dbPath)) return done;
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const holder = foreignHolder(db);
      if (holder === null) return done;
      return { ...done, reason: [done.reason, holder].filter(Boolean).join('; '), isLockForeign: true };
    } finally {
      db.close();
    }
  } catch {
    return done;
  }
}

/** A table without a column that the scan needs was not read: whose it is has to be looked up apart. */
const isUnprovenOwner = async (site: Site, blocked: SiteDetailReport['blocked']): Promise<boolean> =>
  (blocked?.first.some(({ reason }) => reason === 'missing-evidence') ?? false) && (await mayBeOthers(site));

async function lookOutcome(request: LookRequest, found: InspectedSite): Promise<Outcome> {
  const { blocked } = found.report;
  if (!found.isOwnDatabase || (await isUnprovenOwner(request.site, blocked))) {
    return withHolder(request.site, blocked === null ? outcome('empty') : blockedBy(blocked));
  }
  try {
    return await lookWithNotes(request, found);
  } catch (error) {
    const { result, reason } = failureOf(error);
    return outcome(result, { reason: reason ?? null });
  }
}

/** Does not throw for anything that is wrong with the site: the look says it. */
export async function lookAfterSite(request: LookRequest): Promise<Look> {
  const ready = await readyToRead(request.site);
  if (ready.state !== 'ready') {
    const { blocker = null } = 'blocker' in ready ? ready : {};
    const at = (request.now?.() ?? new Date()).toISOString();
    const reason = blocker?.detail ?? 'the database of the site is in use, and has no write-ahead log yet';
    const done = outcome(ready.state, { blocker, reason });
    return { site: request.site.id, at, ...withHolder(request.site, done) };
  }
  const found = await inspectSite(request.site, request.now);
  const { site, scannedAt: at } = found.report;
  return { site, at, ...(await lookOutcome(request, found)) };
}
