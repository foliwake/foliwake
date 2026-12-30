// What a cleaning of old operation details would remove from a site, and why the rest stays (`foliwake operation gc`).
// It only reads: the connection cannot write, and it takes no lease. SQLite itself may make its files `-wal` and
// `-shm` beside a database, as for every reader; the database and an existing `-wal` stay as they are.
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { readStateBinding } from '../../sites/binding-records.js';
import type { Site } from '../../sites/config.js';
import {
  type Blocker,
  type Decision,
  DEFAULT_KEEP_DAYS,
  type Group,
  KEPT_REASONS,
  type KeptReason,
  type OperationFact,
  blockersOf,
  decide,
  groupOf,
  shown,
} from './rule.js';
import { type StateScan, scanState } from './scan.js';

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
  keepDays: number;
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

type Numbers = Pick<SiteDetailReport, 'byAge' | 'removable' | 'kept' | 'withoutLists' | 'stays'>;

function numbersOf(scan: StateScan, now: number): Numbers {
  const input = { facts: scan.facts, waiting: scan.waiting, now };
  const decision = decide(input, DEFAULT_KEEP_DAYS);
  const removable = amountsByGroup(decision.removable);
  return {
    byAge: REPORTED_DAYS.map((days) => ({ days, ...amountOf(decide(input, days).removable) })),
    removable,
    kept: keptAmounts(decision),
    withoutLists: scan.facts.filter((fact) => fact.saved <= 0 || groupOf(fact) === null).length,
    stays: staysOf(scan, removable),
  };
}

const emptyScan = (blockers: Blocker[]): StateScan => ({
  facts: [],
  waiting: new Set(),
  blockers,
  stored: { results: 0, intents: 0, purgeLists: 0, branchOperations: 0 },
  database: { bytes: 0, reusableBytes: 0 },
});

const unreadable = (detail: string): Blocker => ({ reason: 'unreadable', operation: null, detail });

function doesExist(file: string): boolean {
  return statSync(file, { throwIfNoEntry: false }) !== undefined;
}

function scanFile(dbPath: string, site: string): StateScan {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return scanState(db, site);
  } finally {
    db.close();
  }
}

/** The scan of the state database; null: there is none, or it cannot be read, which `blockers` says. */
function scanOrProblem({ dbPath, id }: Site): { scan: StateScan | null; blockers: Blocker[] } {
  try {
    return { scan: doesExist(dbPath) ? scanFile(dbPath, id) : null, blockers: [] };
  } catch (error) {
    return { scan: null, blockers: [unreadable(`the state database cannot be read (${(error as Error).message})`)] };
  }
}

/** Whether the state folder is this site's. One without a record is, until something was published from it. */
async function bindingBlockers({ id, stateDir, storageTarget }: Site, scan: StateScan | null): Promise<Blocker[]> {
  try {
    const record = await readStateBinding(stateDir);
    if (record === null) {
      const isPublished = storageTarget !== null && scan?.facts.some(({ table }) => table === 'operations');
      const detail = 'the state folder has publications, but no record of the site it belongs to';
      return isPublished ? [{ reason: 'missing-evidence', operation: null, detail }] : [];
    }
    if (record.site === id && record.storage_target === storageTarget) return [];
    const owner = `the site ${shown(record.site)} with the storage ${shown(record.storage_target)}`;
    return [{ reason: 'other-site', operation: null, detail: `the state folder belongs to ${owner}` }];
  } catch (error) {
    return [unreadable(`the record of the site that the state folder belongs to cannot be read (${codeOf(error)})`)];
  }
}

const codeOf = (error: unknown): string => String((error as { code?: unknown }).code ?? 'unknown error');

export async function reportSite(site: Site, now: () => Date = () => new Date()): Promise<SiteDetailReport> {
  const scannedAt = now();
  const started = performance.now();
  const { scan, blockers: problems } = scanOrProblem(site);
  const found = scan ?? emptyScan([]);
  const binding = await bindingBlockers(site, scan);
  const blockers = [...problems, ...binding, ...found.blockers, ...blockersOf(found.facts)];
  const numbers = numbersOf(found, scannedAt.getTime());
  return {
    site: site.id,
    database: scan === null ? null : scan.database,
    blocked: blockers.length > 0 ? { total: blockers.length, first: blockers.slice(0, NAMED_BLOCKERS) } : null,
    keepDays: DEFAULT_KEEP_DAYS,
    ...numbers,
    scannedAt: scannedAt.toISOString(),
    scanMs: Math.round(performance.now() - started),
  };
}
