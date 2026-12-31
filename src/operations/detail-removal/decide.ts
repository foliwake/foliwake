// What the owner of the installation chooses for a site in the dashboard. It is the same approval as the yes to
// `foliwake operation gc --apply` (cleaning.ts), and bound to what the dialog showed. For a removal the site is read
// again as of the moment that was shown, and when anything differs, nothing is approved. "Keep everything" needs less:
// see keepAll.

import type { Site } from '../../sites/config.js';
import { FOREVER } from '../../sources/snapshot-retention.js';
import { type CleaningRequest, type CleaningResult, type CommitName, cleanSite } from './cleaning.js';
import { doesExist, unreadable } from './folder.js';
import type { Submission } from './records.js';
import { keepDaysInForce } from './retention.js';
import { type Blocker, isUncertain } from './rule.js';
import { approvalOf, basisOf, digestOf, identityOf } from './site-basis.js';
import { type InspectedSite, type SiteDetailReport, inspectSite } from './site-report.js';
import { isProvenOwner, readyToRead, signOfOthers } from './write-ahead.js';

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
  /** Of `seen` only the site, the setting and the approval (site-basis.ts). */
  basis: string;
}

export interface Decision extends Submission {
  /** For `remove`: everything that was shown. */
  seen: string;
  /** For `keep`: what it rests on. */
  basis: string;
  /** When the site was read that was shown. */
  scannedAt: string;
  /** The account. */
  by: string;
}

/** `changed`: nothing was approved, for something is not as it was shown. `ended`: the engine's own result. */
export type DecisionResult =
  { state: 'changed' } | { state: 'blocked'; blocker: Blocker | null } | { state: 'ended'; cleaning: CleaningResult };

function seenOf(site: Site, { report, candidates }: InspectedSite): string {
  const { keepDays, scannedAt, cutOff, approval, removable } = report;
  const shown = [keepDays.value, scannedAt, cutOff, approval, removable, candidates];
  return digestOf([identityOf(site), shown]);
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
  const { report } = found;
  const basis = basisOf(site, { keepDays: report.keepDays.value, approval: report.approval });
  return { report, isOwnDatabase: await isProvenOwner(site, found), seen: seenOf(site, found), basis };
}

const NO_DATABASE: Blocker = {
  reason: 'missing-evidence',
  operation: null,
  detail: 'the site has no state database yet',
};

/** Why neither choice may be written: an approval would stand in a database that may be another site's. */
async function ownerProblem(site: Site, found: InspectedSite): Promise<Blocker | null> {
  if (await isProvenOwner(site, found)) return null;
  const named = found.report.blocked?.first ?? [];
  const uncertain = named.find(({ reason }) => reason === 'other-site') ?? named.find(isUncertain);
  if (uncertain !== undefined) return uncertain;
  return NO_DATABASE;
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

type Approving = Pick<CleaningRequest, 'site' | 'by' | 'submission' | 'mayApprove' | 'onCommit' | 'signal'>;

/** What both choices give to the engine: who decides, and whom it asks and tells. */
function approvingOf({ site, decision, signal, mayApprove, onApproved }: DecisionRequest): Approving {
  const { id, choice, by } = decision;
  const onCommit = (name: CommitName, when: 'before' | 'after'): void => {
    if (name === 'approval' && when === 'after') onApproved?.();
  };
  const stop = signal === undefined ? {} : { signal };
  return { site, by, submission: { id, choice }, mayApprove, onCommit, ...stop };
}

/** Everything has to be as it was shown: what goes cannot be brought back. */
async function removeShown(request: DecisionRequest): Promise<DecisionResult> {
  const { site, decision, now = () => new Date() } = request;
  const { seen, scannedAt } = decision;
  if (!isRecent(scannedAt, now())) return { state: 'changed' };
  const found = await inspectSite(site, () => new Date(scannedAt));
  const { report: shown, candidates } = found;
  if (seenOf(site, found) !== seen) return { state: 'changed' };
  const notOwn = await ownerProblem(site, found);
  if (notOwn !== null) return { state: 'blocked', blocker: notOwn };
  if (shown.blocked !== null) return { state: 'blocked', blocker: shown.blocked.first[0] ?? null };
  if (shown.keepDays.value === FOREVER) return { state: 'changed' };
  return { state: 'ended', cleaning: await cleanSite({ ...approvingOf(request), shown, candidates }) };
}

async function signOfOthersIn(site: Site): Promise<Blocker | null> {
  if (!doesExist(site.dbPath)) return NO_DATABASE;
  try {
    return await signOfOthers(site);
  } catch (error) {
    return unreadable(`the state database cannot be read (${(error as Error).message})`);
  }
}

/**
 * Not what was counted has to be as it was shown, but only the site, its setting and its approval: a removal by itself
 * that runs meanwhile is the best reason to keep everything. It ends before its next batch, for its approval is gone.
 */
async function keepAll(request: DecisionRequest): Promise<DecisionResult> {
  const { site, decision, now = () => new Date() } = request;
  const sign = await signOfOthersIn(site);
  if (sign !== null) return { state: 'blocked', blocker: sign };
  const keepDays = keepDaysInForce(site.operationDetails);
  const approval = approvalOf(site);
  if (basisOf(site, { keepDays: keepDays.value, approval }) !== decision.basis) return { state: 'changed' };
  const shown = { keepDays, approval, scannedAt: now().toISOString() };
  const cleaning = await cleanSite({ ...approvingOf(request), shown, candidates: [], approves: FOREVER });
  return { state: 'ended', cleaning };
}

export async function decideAbout(request: DecisionRequest): Promise<DecisionResult> {
  const obstacle = await obstacleTo(request.site);
  if (obstacle !== null) return { state: 'blocked', blocker: obstacle };
  return request.decision.choice === 'keep' ? keepAll(request) : removeShown(request);
}
