// What the owner of the installation chooses for a site in the dashboard. It is the same approval as the yes to
// `foliwake operation gc --apply` (cleaning.ts), and bound to what the dialog showed: the site is read again as of the
// moment that was shown, and when anything differs, nothing is approved and the dialog shows the new numbers.
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';

import type { Site } from '../../sites/config.js';
import { FOREVER } from '../../sources/snapshot-retention.js';
import { type CleaningRequest, type CleaningResult, type CommitName, cleanSite } from './cleaning.js';
import { type Blocker, isUncertain } from './rule.js';
import { type InspectedSite, type SiteDetailReport, inspectSite } from './site-report.js';
import { isProvenOwner, readyToRead } from './write-ahead.js';

/** A dialog that was open for longer shows the numbers again: they are not what goes now. */
const SHOWN_FOR_AT_MOST_MS = 60 * 60 * 1000;

/**
 * What the dialog shows. `seen` names all of it, which operations it counted, and where the state folder and the
 * storage are.
 */
export interface ShownSite {
  report: SiteDetailReport;
  /** False: the database is missing, or may be another site's, so neither choice can be written into it. */
  isOwnDatabase: boolean;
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

/** The path and the number that the disk gave it: a folder or file that took its place is another one. */
function placeOf(file: string): string | null {
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat === undefined ? null : `${stat.dev} ${stat.ino} ${realpathSync(file)}`;
}

const identityOf = ({ id, stateDir, dbPath, storageTarget }: Site) => [
  id,
  placeOf(stateDir),
  placeOf(dbPath),
  storageTarget,
];

function seenOf(site: Site, { report, candidates }: InspectedSite): string {
  const { keepDays, scannedAt, cutOff, approval, removable } = report;
  const shown = [keepDays.value, scannedAt, cutOff, approval, removable, candidates];
  const text = JSON.stringify([identityOf(site), shown]);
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
  return { report: found.report, isOwnDatabase: await isProvenOwner(site, found), seen: seenOf(site, found) };
}

/** Why neither choice may be written: an approval would stand in a database that may be another site's. */
async function ownerProblem(site: Site, found: InspectedSite): Promise<Blocker | null> {
  if (await isProvenOwner(site, found)) return null;
  const named = found.report.blocked?.first ?? [];
  const uncertain = named.find(({ reason }) => reason === 'other-site') ?? named.find(isUncertain);
  if (uncertain !== undefined) return uncertain;
  return { reason: 'missing-evidence', operation: null, detail: 'the site has no state database yet' };
}

function isRecent(scannedAt: string, now: Date): boolean {
  const age = now.getTime() - Date.parse(scannedAt);
  return age >= 0 && age <= SHOWN_FOR_AT_MOST_MS;
}

export interface DecisionRequest {
  site: Site;
  decision: Decision;
  signal?: AbortSignal;
  /** Whether the account may still decide, asked right before the approval is written (cleaning.ts). */
  mayApprove: () => Promise<boolean>;
  /** The approval is written: what comes after it is only the removal. */
  onApproved?: () => void;
  now?: () => Date;
}

export async function decideAbout(request: DecisionRequest): Promise<DecisionResult> {
  const { site, decision, signal, mayApprove, onApproved, now = () => new Date() } = request;
  const { choice, seen, scannedAt, by } = decision;
  if (!isRecent(scannedAt, now())) return { state: 'changed' };
  const obstacle = await obstacleTo(site);
  if (obstacle !== null) return { state: 'blocked', blocker: obstacle };
  const found = await inspectSite(site, () => new Date(scannedAt));
  const { report: shown, candidates } = found;
  if (seenOf(site, found) !== seen) return { state: 'changed' };
  const notOwn = await ownerProblem(site, found);
  if (notOwn !== null) return { state: 'blocked', blocker: notOwn };
  const isRemoval = choice === 'remove';
  if (isRemoval && shown.blocked !== null) return { state: 'blocked', blocker: shown.blocked.first[0] ?? null };
  if (isRemoval && shown.keepDays.value === FOREVER) return { state: 'changed' };
  const onCommit = (name: CommitName, when: 'before' | 'after'): void => {
    if (name === 'approval' && when === 'after') onApproved?.();
  };
  const stop = signal === undefined ? {} : { signal };
  const run: CleaningRequest = { site, shown, candidates, by, mayApprove, onCommit, ...stop };
  const cleaning = await cleanSite(isRemoval ? run : { ...run, approves: FOREVER });
  return { state: 'ended', cleaning };
}
