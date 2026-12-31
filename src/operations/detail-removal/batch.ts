// One batch of a cleaning, inside a write transaction that the caller holds: what may go is decided again from the
// rows as they are now, a few of them lose their lists, and the journal says so in the same commit. So a stop at any
// point leaves whole batches, and a journal that is true for them.
import type { DatabaseSync } from 'node:sqlite';

import type { StateFolder } from './folder.js';
import { type Counts, noteBatch } from './records.js';
import { isRecord, reducedIntent, reducedSyncResult } from './removable-lists.js';
import type { KnownRows } from './known-rows.js';
import { type Blocker, type OperationFact, blockersOf, groupOf, hasLists, keptReasonOf } from './rule.js';
import { type LargeTable, type ScannedSite, releaseOf } from './scan.js';

/** At most so many rows, and so many bytes of whole bodies; a larger row goes alone. */
export interface BatchLimits {
  rows: number;
  bytes: number;
}

export const BATCH_LIMITS: BatchLimits = { rows: 20, bytes: 8 * 1024 ** 2 };

/** The rule of a run: it does not change while the run goes on. */
export interface RunRule {
  keepDays: number;
  /** The moment that the person was shown, from which the age counts. */
  now: number;
}

/** An operation that a person was shown as one whose lists go. */
export interface Candidate {
  table: LargeTable;
  id: string;
}

export interface BatchWork {
  db: DatabaseSync;
  site: ScannedSite;
  folder: StateFolder;
  rule: RunRule;
  known: KnownRows;
  /** Nothing else goes, whatever is old enough by now. The oldest come first. */
  candidates: Iterable<Candidate>;
  limits: BatchLimits;
  /** The row of the journal. */
  run: string;
  at: string;
}

/** `taken`: the candidates that lost their lists. */
export type BatchOutcome = { blockers: Blocker[] } | { removed: Counts & { bytes: number }; taken: Candidate[] };

interface Pick {
  candidate: Candidate;
  fact: OperationFact;
}

const BODIES = {
  operations: {
    read: 'SELECT intent AS body FROM operations WHERE operation_id = ? AND details_removed_at IS NULL',
    write: `UPDATE operations SET intent = ?, details_removed_at = ?
      WHERE operation_id = ? AND details_removed_at IS NULL`,
    reduce: (body: unknown) => (isRecord(body) ? reducedIntent(body) : null),
  },
  core_operations: {
    read: 'SELECT result AS body FROM core_operations WHERE id = ? AND details_removed_at IS NULL',
    write: 'UPDATE core_operations SET result = ?, details_removed_at = ? WHERE id = ? AND details_removed_at IS NULL',
    reduce: reducedSyncResult,
  },
} as const;

/** The first candidates that may go now, as many as fit. */
function firstOf({ known, candidates, limits }: BatchWork, mayGo: (fact: OperationFact) => boolean): Pick[] {
  const picked: Pick[] = [];
  let bytes = 0;
  for (const candidate of candidates) {
    const fact = known.row(candidate.table, candidate.id)?.fact;
    if (fact === undefined || !mayGo(fact)) continue;
    if (picked.length > 0 && (picked.length >= limits.rows || bytes + fact.size > limits.bytes)) break;
    picked.push({ candidate, fact });
    bytes += fact.size;
  }
  return picked;
}

const isSame = (a: OperationFact['release'], b: OperationFact['release']): boolean =>
  a?.channel === b?.channel && a?.generation === b?.generation;

/** Whether a body just read is the one that was decided about: of this site, and of the same release. */
function isAsDecided({ site }: BatchWork, { candidate, fact }: Pick, body: unknown): boolean {
  if (candidate.table !== 'operations') return true;
  if (!isRecord(body) || !isSame(releaseOf(body), fact.release)) return false;
  return site.mayHaveOtherNames || body.site === undefined || body.site === site.id;
}

function removeLists(work: BatchWork, pick: Pick): void {
  const { db, at } = work;
  const { table, id } = pick.candidate;
  const { read, write, reduce } = BODIES[table];
  const body: unknown = JSON.parse(String(db.prepare(read).get(id)?.body ?? null));
  const reduced = reduce(body);
  if (reduced === null || !isAsDecided(work, pick, body)) {
    throw new Error(`the record of operation ${id} is not what was read before`);
  }
  const { changes } = db.prepare(write).run(JSON.stringify(reduced), at, id);
  if (Number(changes) !== 1) throw new Error(`operation ${id} was not changed as expected`);
}

/** Nothing is removed when the site has a blocker, or when none of the candidates may go any more. */
export function removeBatch(work: BatchWork): BatchOutcome {
  const { db, site, folder, rule, known, run, at } = work;
  const { facts, waiting, blockers } = known.factsNow(site);
  const all = [
    ...folder.blockersWith(facts.some(({ table }) => table === 'operations')),
    ...blockers,
    ...blockersOf(facts),
  ];
  if (all.length > 0) return { blockers: all };
  const keptReason = keptReasonOf({ facts, waiting, now: rule.now }, rule.keepDays);
  const picked = firstOf(work, (fact) => hasLists(fact) && keptReason(fact) === null);
  const removed = { previews: 0, publications: 0, syncs: 0, bytes: 0 };
  for (const pick of picked) {
    const group = groupOf(pick.fact);
    if (group === null) throw new Error(`operation ${pick.fact.id} has no lists`);
    removeLists(work, pick);
    removed[group] += 1;
    removed.bytes += pick.fact.saved;
  }
  if (picked.length > 0) noteBatch(db, run, { ...removed, at });
  return { removed, taken: picked.map(({ candidate }) => candidate) };
}
