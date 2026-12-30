// One batch of a cleaning, inside a write transaction that the caller holds: what may go is decided again from the
// rows as they are now, a few of them lose their lists, and the journal says so in the same commit. So a stop at any
// point leaves whole batches, and a journal that is true for them.
import type { DatabaseSync } from 'node:sqlite';

import type { StateFolder } from './folder.js';
import { type Counts, noteBatch } from './records.js';
import { isRecord, reducedIntent, reducedSyncResult } from './removable-lists.js';
import { type Blocker, type OperationFact, blockersOf, decide, groupOf } from './rule.js';
import { type KnownRows, type ScannedSite, readFacts } from './scan.js';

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

export interface BatchWork {
  db: DatabaseSync;
  site: ScannedSite;
  folder: StateFolder;
  rule: RunRule;
  known: KnownRows;
  limits: BatchLimits;
  /** The row of the journal. */
  run: string;
  at: string;
}

export type BatchOutcome = { blockers: Blocker[] } | { removed: Counts & { bytes: number } };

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

/** The first ones that fit: the oldest go first. */
function firstOf(removable: readonly OperationFact[], limits: BatchLimits): OperationFact[] {
  const picked: OperationFact[] = [];
  let bytes = 0;
  for (const fact of [...removable].sort((a, b) => a.at - b.at)) {
    if (picked.length > 0 && (picked.length >= limits.rows || bytes + fact.size > limits.bytes)) break;
    picked.push(fact);
    bytes += fact.size;
  }
  return picked;
}

function removeLists({ db, at }: BatchWork, { table, id }: OperationFact): void {
  if (table === 'branch_operations') throw new Error(`operation ${id} has no lists`);
  const { read, write, reduce } = BODIES[table];
  const reduced = reduce(JSON.parse(String(db.prepare(read).get(id)?.body)));
  if (reduced === null) throw new Error(`the record of operation ${id} is not what it was a moment ago`);
  const { changes } = db.prepare(write).run(JSON.stringify(reduced), at, id);
  if (Number(changes) !== 1) throw new Error(`operation ${id} was not changed as expected`);
}

/** Nothing is removed when the site has a blocker, or when nothing is due any more. */
export function removeBatch(work: BatchWork): BatchOutcome {
  const { db, site, folder, rule, known, limits, run, at } = work;
  const { facts, waiting, blockers } = readFacts(db, site, known);
  const all = [...folder.blockersWith(facts), ...blockers, ...blockersOf(facts)];
  if (all.length > 0) return { blockers: all };
  const picked = firstOf(decide({ facts, waiting, now: rule.now }, rule.keepDays).removable, limits);
  const removed = { previews: 0, publications: 0, syncs: 0, bytes: 0 };
  for (const fact of picked) {
    const group = groupOf(fact);
    if (group === null) throw new Error(`operation ${fact.id} has no lists`);
    removeLists(work, fact);
    removed[group] += 1;
    removed.bytes += fact.saved;
  }
  if (picked.length > 0) noteBatch(db, run, { ...removed, at });
  return { removed };
}
