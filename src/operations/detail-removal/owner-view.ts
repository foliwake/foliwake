// What the owner sees of the old operations of a site under History › Activity. It is cheap: it reads the approval, the
// journal and the notes of the server's last look, not the operations. So each fact has its time: what the last look
// counted or met is told as of then, and only what is read here is told as of now.
import type { DatabaseSync } from 'node:sqlite';

import { rollBack } from '../../shared/sqlite-transaction.js';
import type { Site } from '../../sites/config.js';
import { FOREVER, type InForce } from '../../sources/snapshot-retention.js';
import { readStateFolder, unreadable } from './folder.js';
import { type DueCount, type LastLook, readLook } from './looks.js';
import {
  type Approval,
  type Cleaning,
  type StoredDecision,
  automaticKeepDays,
  isApproved,
  lastCleaning,
  readApproval,
  readDecision,
} from './records.js';
import { type KeepDays, keepDaysInForce } from './retention.js';
import { basisOf, readFrom } from './site-basis.js';
import { type Blocker, DAY_MS, isUncertain } from './rule.js';

/** Work and other processes end by themselves; after this time somebody should know that they did not. */
const PATIENCE_MS = 7 * DAY_MS;

/** What "Finish it" can finish: an operation of core, or a commit of the publisher whose answer never came. */
export type Finishable = { kind: 'operation'; id: string } | { kind: 'commit'; id: string; of: 'live' | 'preview' };

export interface DetailsProblem {
  /**
   * `unclear`: damaged, unknown or not provable, so waiting does not help. `waiting`: busy or unfinished for long.
   * `held`: the steady time of the clock begins again and again. `locked`: a process of another host name has the site.
   */
  kind: 'unclear' | 'waiting' | 'held' | 'locked';
  since: string | null;
  /** The look of the server that met it; null: it is so now. */
  seenAt: string | null;
  operation: string | null;
  reason: string;
  /** Null: recovery has nothing to do here. */
  finish: Finishable | null;
}

export interface DueSince extends DueCount {
  /** What kept the lists from going at that look; null: nothing did. */
  obstacle: { operation: string | null; reason: string } | null;
}

export interface DetailsView {
  /** The site, the setting and the approval in one (site-basis.ts); null: the database cannot be read. */
  basis: string | null;
  keepDays: InForce<KeepDays>;
  approval: Approval | null;
  lastCleaning: Cleaning | null;
  /** What the last look counted and nobody has approved; null: nothing, or nobody has to be asked. */
  due: DueSince | null;
  /** From when on the server removes by itself, while its clock has not gone on for long enough; else null. */
  startsAt: string | null;
  problem: DetailsProblem | null;
}

interface Stored {
  approval: Approval | null;
  lastCleaning: Cleaning | null;
  look: LastLook | null;
  hasPublications: boolean;
  finish: Finishable | null;
}

const EMPTY: Stored = { approval: null, lastCleaning: null, look: null, hasPublications: false, finish: null };

const hasTable = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

/** An operation of core whose process is gone, or whose outcome is not known. */
const STOPPED = `
  SELECT 1 FROM core_operations
  WHERE id = ? AND (state = 'unknown' OR (state IN ('queued', 'running') AND lease_until < ?))`;
const COMMIT = "SELECT kind FROM operations WHERE operation_id = ? AND state IN ('commit_pending', 'commit_unknown')";

function finishableOf(db: DatabaseSync, id: string | null, now: Date): Finishable | null {
  if (id === null) return null;
  if (hasTable(db, 'core_operations') && db.prepare(STOPPED).get(id, now.getTime())) return { kind: 'operation', id };
  const commit = hasTable(db, 'operations') ? db.prepare(COMMIT).get(id) : undefined;
  return commit === undefined ? null : { kind: 'commit', id, of: commit.kind === 'preview' ? 'preview' : 'live' };
}

const hasPublications = (db: DatabaseSync): boolean =>
  hasTable(db, 'operations') && db.prepare('SELECT 1 FROM operations LIMIT 1').get() !== undefined;

function storedIn(db: DatabaseSync, id: string, now: Date): Stored {
  db.exec('BEGIN');
  try {
    const look = readLook(db, id);
    return {
      approval: readApproval(db, id),
      lastCleaning: lastCleaning(db, id),
      look,
      hasPublications: hasPublications(db),
      finish: finishableOf(db, look?.problem?.blocker?.operation ?? null, now),
    };
  } finally {
    rollBack(db);
  }
}

const readStored = (site: Site, now: Date): Stored => readFrom(site, (db) => storedIn(db, site.id, now)) ?? EMPTY;

type Seen = Pick<DetailsProblem, 'since' | 'seenAt'>;
const NOW_SEEN: Seen = { since: null, seenAt: null };

const unclear = ({ operation, detail }: Blocker, seen: Seen): DetailsProblem => ({
  kind: 'unclear',
  ...seen,
  operation,
  reason: detail,
  finish: null,
});

function problemOfLook({ look, finish }: Stored, now: Date): DetailsProblem | null {
  if (look === null || look.problem === null) return null;
  const { kind, reason, blocker, since } = look.problem;
  const seen = { since, seenAt: look.at };
  if (kind === 'held' || kind === 'locked') return { kind, ...seen, operation: null, reason, finish: null };
  if (blocker !== null && isUncertain(blocker)) return unclear(blocker, seen);
  if (now.getTime() - Date.parse(since) < PATIENCE_MS) return null;
  return { kind: 'waiting', ...seen, operation: blocker?.operation ?? null, reason, finish };
}

const isKept = (approval: Approval | null, setting: KeepDays): boolean =>
  setting === FOREVER || approval?.keepDays === FOREVER;

function startOf({ approval, look }: Stored, setting: KeepDays, now: Date): string | null {
  if (automaticKeepDays(approval, setting) === null || look === null) return null;
  return Date.parse(look.settledAt) > now.getTime() ? look.settledAt : null;
}

function dueOf({ approval, look }: Stored, setting: KeepDays): DetailsView['due'] {
  const due = look?.due ?? null;
  if (look === null || due === null || due.operations === 0) return null;
  if (isKept(approval, setting) || isApproved(approval, setting)) return null;
  const { problem } = look;
  const obstacle = problem === null ? null : { operation: problem.blocker?.operation ?? null, reason: problem.reason };
  return { ...due, obstacle };
}

/** The decision of the dashboard that was approved under this ID; null: none was. Throws when it cannot be read. */
export const storedDecision = (site: Site, id: string): StoredDecision | null =>
  readFrom(site, (db) => readDecision(db, site.id, id));

/** While everything is kept, nothing can stand in the way of a removal. */
export async function detailsView(site: Site, now = new Date()): Promise<DetailsView> {
  const keepDays = keepDaysInForce(site.operationDetails);
  const folder = await readStateFolder(site);
  let stored = EMPTY;
  let blocker: Blocker | undefined;
  try {
    stored = readStored(site, now);
  } catch (error) {
    blocker = unreadable(`the state database cannot be read (${(error as Error).message})`);
  }
  blocker ??= folder.blockersWith(stored.hasPublications).find(isUncertain);
  const found = blocker === undefined ? problemOfLook(stored, now) : unclear(blocker, NOW_SEEN);
  const problem = isKept(stored.approval, keepDays.value) ? null : found;
  const isRead = blocker?.reason !== 'unreadable';
  return {
    basis: isRead ? basisOf(site, { keepDays: keepDays.value, approval: stored.approval }) : null,
    keepDays,
    approval: stored.approval,
    lastCleaning: stored.lastCleaning,
    due: found === null ? dueOf(stored, keepDays.value) : null, // else the problem says what there is to say
    startsAt: startOf(stored, keepDays.value, now),
    problem,
  };
}
