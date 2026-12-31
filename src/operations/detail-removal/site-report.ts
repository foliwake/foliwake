// What a cleaning of old operation details would remove from a site, and why the rest stays (`foliwake operation gc`).
// It only reads: the connection cannot write, and it takes no lease. SQLite itself may make its files `-wal` and
// `-shm` beside a database, as for every reader; the database and an existing `-wal` stay as they are.
import { DatabaseSync } from 'node:sqlite';

import { rollBack } from '../../shared/sqlite-transaction.js';
import type { Site } from '../../sites/config.js';
import { FOREVER, type InForce } from '../../sources/snapshot-retention.js';
import type { Candidate } from './batch.js';
import { doesExist, readStateFolder, unreadable } from './folder.js';
import { type Approval, type Cleaning, automaticKeepDays, lastCleaning, readApproval } from './records.js';
import { type KeepDays, daysOf, keepDaysInForce } from './retention.js';
import {
  type Blocker,
  DAY_MS,
  type Decision,
  type Group,
  KEPT_REASONS,
  type KeptReason,
  type OperationFact,
  blockersOf,
  decide,
  groupOf,
  hasLists,
  isUncertain,
} from './rule.js';
import { type ScannedSite, type StateScan, scanState } from './scan.js';

/** The ages at which a report tells how much could go. */
export const REPORTED_DAYS = [7, 14, 30, 90] as const;
/** The blocking operations that a report names; it counts all. */
const NAMED_BLOCKERS = 10;

export interface Amount {
  operations: number;
  /** Net: without the counts and the note that take the place of the lists. */
  bytes: number;
}

export interface SiteDetailReport {
  site: string;
  /** Null: there is no state database yet, or it cannot be read. */
  database: StateScan['database'] | null;
  /** While there is one, nothing of the site would be removed, whatever the numbers say. */
  blocked: { total: number; first: Blocker[] } | null;
  keepDays: InForce<KeepDays>;
  /** What ended before it may lose its lists; null: nothing may. */
  cutOff: string | null;
  /** What was approved for the site, and the run that began last; null: none. */
  approval: Approval | null;
  lastCleaning: Cleaning | null;
  byAge: Array<Amount & { days: number }>;
  removable: Record<Group, Amount>;
  kept: Record<KeptReason, Amount>;
  /** Operations of any kind that have no lists, or too short ones to gain anything. */
  withoutLists: number;
  /** Bytes that stay in the largest columns with `keepDays`. */
  stays: StateScan['stored'];
  scannedAt: string;
  scanMs: number;
}

const amountOf = (facts: readonly OperationFact[]): Amount => ({
  operations: facts.length,
  bytes: facts.reduce((sum, { saved }) => sum + saved, 0),
});

function amountsByGroup(facts: readonly OperationFact[]): Record<Group, Amount> {
  const of = (group: Group): Amount => amountOf(facts.filter((fact) => groupOf(fact) === group));
  return { previews: of('previews'), publications: of('publications'), syncs: of('syncs') };
}

function staysOf({ stored }: StateScan, removable: Record<Group, Amount>): StateScan['stored'] {
  const { previews, publications, syncs } = removable;
  const intents = stored.intents - previews.bytes - publications.bytes;
  return { ...stored, results: stored.results - syncs.bytes, intents };
}

const keptAmounts = ({ kept }: Decision): Record<KeptReason, Amount> =>
  Object.fromEntries(KEPT_REASONS.map((reason) => [reason, amountOf(kept[reason])])) as Record<KeptReason, Amount>;

/** The oldest first; of the same time in a fixed order, for a confirmation holds it. */
const candidatesOf = (removable: readonly OperationFact[]): Candidate[] =>
  [...removable]
    .sort((a, b) => a.at - b.at || (`${a.table} ${a.id}` < `${b.table} ${b.id}` ? -1 : 1))
    .flatMap(({ table, id }) => (table === 'branch_operations' ? [] : [{ table, id }]));

type Numbers = Pick<SiteDetailReport, 'byAge' | 'removable' | 'kept' | 'withoutLists' | 'stays'>;

function numbersOf(scan: StateScan, now: number, keepDays: KeepDays): { numbers: Numbers; candidates: Candidate[] } {
  const input = { facts: scan.facts, waiting: scan.waiting, now };
  const decision = decide(input, daysOf(keepDays));
  const removable = amountsByGroup(decision.removable);
  const numbers = {
    byAge: REPORTED_DAYS.map((days) => ({ days, ...amountOf(decide(input, days).removable) })),
    removable,
    kept: keptAmounts(decision),
    withoutLists: scan.facts.filter((fact) => !hasLists(fact)).length,
    stays: staysOf(scan, removable),
  };
  return { numbers, candidates: candidatesOf(decision.removable) };
}

function automaticOf(read: FileScan | null, now: number, setting: KeepDays): InspectedSite['automatic'] {
  const keepDays = automaticKeepDays(read?.approval ?? null, setting);
  if (read === null || keepDays === null) return null;
  const { removable } = decide({ facts: read.scan.facts, waiting: read.scan.waiting, now }, keepDays);
  return { keepDays, candidates: candidatesOf(removable) };
}

const EMPTY_SCAN: StateScan = {
  facts: [],
  waiting: new Set(),
  blockers: [],
  stored: { results: 0, intents: 0, purgeLists: 0, branchOperations: 0 },
  database: { bytes: 0, reusableBytes: 0 },
};

interface FileScan {
  scan: StateScan;
  approval: Approval | null;
  lastCleaning: Cleaning | null;
}

/** All in one transaction: the operations, the approval and the journal are of the same moment. */
function scanFile(dbPath: string, site: ScannedSite): FileScan {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN');
    const scan = scanState(db, site);
    return { scan, approval: readApproval(db, site.id), lastCleaning: lastCleaning(db, site.id) };
  } finally {
    rollBack(db);
    db.close();
  }
}

/** The scan of the state database; null: there is none, or it cannot be read, which `blockers` says. */
function scanOrProblem(dbPath: string, site: ScannedSite): { read: FileScan | null; blockers: Blocker[] } {
  try {
    return { read: doesExist(dbPath) ? scanFile(dbPath, site) : null, blockers: [] };
  } catch (error) {
    return { read: null, blockers: [unreadable(`the state database cannot be read (${(error as Error).message})`)] };
  }
}

const hasPublications = (facts: readonly OperationFact[]): boolean => facts.some(({ table }) => table === 'operations');

/** The blockers as a report has them, those that time does not solve before unfinished work; null: none. */
export function blockedBy(blockers: readonly Blocker[]): SiteDetailReport['blocked'] {
  if (blockers.length === 0) return null;
  const sorted = [...blockers.filter(isUncertain), ...blockers.filter((blocker) => !isUncertain(blocker))];
  return { total: blockers.length, first: sorted.slice(0, NAMED_BLOCKERS) };
}

/** The time before which an operation has to have ended, for lists that stay `keepDays`; null: no time is. */
export const cutOffOf = (now: Date, keepDays: KeepDays): string | null =>
  keepDays === FOREVER ? null : new Date(now.getTime() - keepDays * DAY_MS).toISOString();

export interface InspectedSite {
  report: SiteDetailReport;
  /** The operations that the report counts as removable, the oldest first. */
  candidates: Candidate[];
  /** What may go without asking anybody, by the setting and the approval together; null: nothing ever does. */
  automatic: { keepDays: number; candidates: Candidate[] } | null;
  /** Whether the database can be read and nothing in or beside it says that it may be another site's. */
  isOwnDatabase: boolean;
}

export const reportSite = async (site: Site, now?: () => Date): Promise<SiteDetailReport> =>
  (await inspectSite(site, now)).report;

export async function inspectSite(site: Site, now: () => Date = () => new Date()): Promise<InspectedSite> {
  const scannedAt = now();
  const started = performance.now();
  const keepDays = keepDaysInForce(site.operationDetails);
  const folder = await readStateFolder(site);
  const { read, blockers } = scanOrProblem(site.dbPath, { id: site.id, mayHaveOtherNames: folder.mayHaveOtherNames });
  const found = read?.scan ?? EMPTY_SCAN;
  const ofFolder = folder.blockersWith(hasPublications(found.facts));
  const all = [...blockers, ...ofFolder, ...found.blockers, ...blockersOf(found.facts)];
  const { numbers, candidates } = numbersOf(found, scannedAt.getTime(), keepDays.value);
  const report = {
    site: site.id,
    database: read?.scan.database ?? null,
    blocked: blockedBy(all),
    keepDays,
    cutOff: cutOffOf(scannedAt, keepDays.value),
    approval: read?.approval ?? null,
    lastCleaning: read?.lastCleaning ?? null,
    ...numbers,
    scannedAt: scannedAt.toISOString(),
    scanMs: Math.round(performance.now() - started),
  };
  const isForeign = ofFolder.some(isUncertain) || all.some(({ reason }) => reason === 'other-site');
  const automatic = automaticOf(read, scannedAt.getTime(), keepDays.value);
  return { report, candidates, automatic, isOwnDatabase: read !== null && !isForeign };
}
