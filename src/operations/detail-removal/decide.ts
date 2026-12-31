// What the owner of the installation chooses for a site in the dashboard. It is the same approval as the yes to
// `foliwake operation gc --apply` (cleaning.ts), and bound to what the dialog showed: the site is read again as of the
// moment that was shown, and when anything differs, nothing is approved and the dialog shows the new numbers.
import { createHash } from 'node:crypto';

import type { Site } from '../../sites/config.js';
import { FOREVER } from '../../sources/snapshot-retention.js';
import { type CleaningRequest, type CleaningResult, type CommitName, cleanSite } from './cleaning.js';
import type { Blocker } from './rule.js';
import { type InspectedSite, type SiteDetailReport, inspectSite } from './site-report.js';
import { readyToRead } from './write-ahead.js';

/** A dialog that was open for longer shows the numbers again: they are not what goes now. */
const SHOWN_FOR_AT_MOST_MS = 60 * 60 * 1000;

/** What the dialog shows. `seen` names all of it, and which operations it counted. */
export interface ShownSite {
  report: SiteDetailReport;
  seen: string;
}

export interface Decision {
  /** `remove`: what was shown goes now, and the server goes on by itself. `keep`: nothing is ever removed. */
  choice: 'remove' | 'keep';
  seen: string;
  /** When the site was read that was shown. */
  scannedAt: string;
  /** The account. */
  by: string;
}

/** `changed`: nothing was approved, for something is not as it was shown. `ended`: the engine's own result. */
export type DecisionResult =
  { state: 'changed' } | { state: 'blocked'; blocker: Blocker | null } | { state: 'ended'; cleaning: CleaningResult };

function seenOf({ report, candidates }: InspectedSite): string {
  const { site, keepDays, cutOff, approval, removable } = report;
  const text = JSON.stringify([site, keepDays.value, cutOff, approval, removable, candidates]);
  return createHash('sha256').update(text).digest('hex');
}

/** Why the operations cannot be read now without keeping out others; null: they can. */
async function obstacleTo(site: Site): Promise<Blocker | null> {
  const ready = await readyToRead(site);
  if (ready.state === 'ready') return null;
  if (ready.state === 'blocked') return ready.blocker;
  return { reason: 'unfinished', operation: null, detail: 'somebody uses the database of the site; try again soon' };
}

export async function showSite(site: Site, now?: () => Date): Promise<ShownSite | { obstacle: Blocker }> {
  const obstacle = await obstacleTo(site);
  if (obstacle !== null) return { obstacle };
  const found = await inspectSite(site, now);
  return { report: found.report, seen: seenOf(found) };
}

function isRecent(scannedAt: string, now: Date): boolean {
  const age = now.getTime() - Date.parse(scannedAt);
  return age >= 0 && age <= SHOWN_FOR_AT_MOST_MS;
}

export interface DecisionRequest {
  site: Site;
  decision: Decision;
  signal?: AbortSignal;
  /** The approval is written: what comes after it is only the removal. */
  onApproved?: () => void;
  now?: () => Date;
}

export async function decideAbout(request: DecisionRequest): Promise<DecisionResult> {
  const { site, decision, signal, onApproved, now = () => new Date() } = request;
  const { choice, seen, scannedAt, by } = decision;
  if (!isRecent(scannedAt, now())) return { state: 'changed' };
  const obstacle = await obstacleTo(site);
  if (obstacle !== null) return { state: 'blocked', blocker: obstacle };
  const found = await inspectSite(site, () => new Date(scannedAt));
  const { report: shown, candidates } = found;
  if (seenOf(found) !== seen) return { state: 'changed' };
  const isRemoval = choice === 'remove';
  if (isRemoval && shown.blocked !== null) return { state: 'blocked', blocker: shown.blocked.first[0] ?? null };
  if (isRemoval && shown.keepDays.value === FOREVER) return { state: 'changed' };
  const onCommit = (name: CommitName, when: 'before' | 'after'): void => {
    if (name === 'approval' && when === 'after') onApproved?.();
  };
  const run: CleaningRequest = { site, shown, candidates, by, onCommit, ...(signal === undefined ? {} : { signal }) };
  const cleaning = await cleanSite(isRemoval ? run : { ...run, approves: FOREVER });
  return { state: 'ended', cleaning };
}
