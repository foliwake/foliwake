// One look of the server at a site, which nobody asked for: it notes that it was there (looks.ts), and removes the
// lists that are old enough, when a person has approved that for the site. It uses the same engine as
// `foliwake operation gc --apply` (cleaning.ts), and goes by the longer time of the approval and the setting. Without
// an approval it only counts.
//
// Others come first. It gives up at once when somebody works on the site, and is tried again later.
import type { Site } from '../../sites/config.js';
import { isBusy } from '../../shared/sqlite-wal.js';
import { type CleaningResult, type Removed, cleanSite } from './cleaning.js';
import { type LookNote, type Observation, noteResult, noteSeen, openForNotes } from './looks.js';
import { type Blocker, isUncertain } from './rule.js';
import { type InspectedSite, type SiteDetailReport, inspectSite } from './site-report.js';

/** Who removes, in the journal. */
const BY = 'server';
/** Between two batches: a publication that waits for the site looks for its turn far more often. */
const PAUSE_MS = 1000;

/**
 * `empty`: the site has no state database yet. `good`: nothing was in the way. `changed`: the setting or the approval
 * was changed meanwhile. `stopped`: the server ends.
 */
export type LookResult = 'empty' | 'good' | 'blocked' | 'busy' | 'changed' | 'stopped' | 'failed';

export interface Look {
  site: string;
  at: string;
  result: LookResult;
  /** Why it is not good; null when it is, or when `result` says it. */
  reason: string | null;
  blocker: Blocker | null;
  /** What went; null: nothing was to go, or nothing may yet. */
  removed: Removed | null;
}

export interface LookRequest {
  site: Site;
  /** Ends it after the batch that is being done. */
  signal?: AbortSignal;
  now?: () => Date;
  pauseMs?: number;
}

type Outcome = Pick<Look, 'result' | 'reason' | 'blocker' | 'removed'>;

const outcome = (result: LookResult, more: Partial<Outcome> = {}): Outcome => ({
  result,
  reason: null,
  blocker: null,
  removed: null,
  ...more,
});

const blockedBy = (blocked: SiteDetailReport['blocked'], removed: Removed | null = null): Outcome => {
  const blocker = blocked?.first[0] ?? null;
  return outcome('blocked', { blocker, reason: blocker?.detail ?? null, removed });
};

/** Whether the state may be another site's, or cannot be read as a whole: nothing is written into it then. */
const isForeignOrUnclear = ({ blocked }: SiteDetailReport): boolean =>
  blocked?.first.some((blocker) => isUncertain(blocker) && blocker.operation === null) ?? false;

const RESULTS: Record<CleaningResult['ended'], LookResult> = {
  done: 'good',
  stopped: 'stopped',
  busy: 'busy',
  blocked: 'blocked',
  'setting-changed': 'changed',
  'approval-changed': 'changed',
  failed: 'failed',
};

/** Removes what may go now. Nothing is written when that is nothing: a journal of empty runs would only grow. */
async function clean(request: LookRequest, found: InspectedSite, { isSettled }: Observation): Promise<Outcome> {
  const { site, signal, pauseMs = PAUSE_MS } = request;
  const { report: shown, automatic } = found;
  if (automatic === null || automatic.candidates.length === 0 || !isSettled) return outcome('good');
  const { candidates, keepDays: automaticKeepDays } = automatic;
  const stop = signal === undefined ? {} : { signal };
  const run = { site, shown, candidates, automaticKeepDays, by: BY, pauseMs, patienceMs: 0, ...stop };
  const { ended, reason, blocked, removed } = await cleanSite(run);
  if (ended === 'blocked') return blockedBy(blocked, removed);
  return outcome(RESULTS[ended], { reason, removed });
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
function noteOf({ result, reason, blocker, removed }: Outcome, report: SiteDetailReport): LookNote | null {
  if (result === 'stopped' || result === 'changed') return null;
  const due = dueAfter(report, removed);
  const isGood = result === 'good' || (result === 'busy' && (removed?.batches ?? 0) > 0);
  return { problem: isGood ? null : { reason: reason ?? result, blocker }, due };
}

async function lookWithNotes(request: LookRequest, found: InspectedSite): Promise<Outcome> {
  const { site, now = () => new Date() } = request;
  const db = openForNotes(site.dbPath);
  if (db === null) return outcome('empty');
  try {
    const seen = noteSeen(db, site.id, found.report.scannedAt, now);
    const { blocked } = found.report;
    const done = blocked === null ? await clean(request, found, seen) : blockedBy(blocked);
    const note = noteOf(done, found.report);
    if (note !== null) noteResult(db, site.id, note);
    return done;
  } finally {
    db.close();
  }
}

async function lookOutcome(request: LookRequest, found: InspectedSite): Promise<Outcome> {
  const { report } = found;
  if (isForeignOrUnclear(report)) return blockedBy(report.blocked);
  if (report.database === null) return outcome('empty');
  try {
    return await lookWithNotes(request, found);
  } catch (error) {
    const reason = (error as Error).message;
    return outcome(isBusy(error) ? 'busy' : 'failed', { reason });
  }
}

/** Does not throw for anything that is wrong with the site: the look says it. */
export async function lookAfterSite(request: LookRequest): Promise<Look> {
  const found = await inspectSite(request.site, request.now);
  const { site, scannedAt: at } = found.report;
  return { site, at, ...(await lookOutcome(request, found)) };
}
