// Whether a storage move holds the site's publishing now. A move holds it while its operation runs:
//   - for the whole move when the owner chose to pause publishing (`paused`);
//   - for the switch in any case (`switching`: seconds, while the last changes are copied under the site's
//     locks and the site is pointed at the new storage).
// A move whose operation ended or whose process is gone (its lease ran out) holds nothing: a stop, a
// failure and a crash release publishing without anyone running recovery first; a resume takes it again.
import type { DatabaseSync } from 'node:sqlite';

import { withMoveStore } from './move-store.js';
import { RUNNING_STATES } from './move-runs.js';

export interface PublishingHold {
  move: string;
  /** The owner paused publishing for the whole move. */
  paused: boolean;
  /** The move is switching the site over now. */
  switching: boolean;
}

/** Refused while a storage move holds the site's publishing (core answers STORAGE_MOVE_IN_PROGRESS). */
export class PublishingHeldError extends Error {
  readonly code = 'STORAGE_MOVE_IN_PROGRESS';
  readonly hold: PublishingHold;

  constructor(hold: PublishingHold) {
    super(`a storage move (${hold.move}) holds publishing of this site`);
    this.name = 'PublishingHeldError';
    this.hold = hold;
  }
}

const RUNNING = RUNNING_STATES.map((state) => `'${state}'`).join(', ');

const HOLD_SQL = `SELECT m.id, m.state, m.pause_publishing FROM storage_moves m
  JOIN core_operations o ON o.id = m.last_operation
  WHERE m.site = ? AND m.state IN (${RUNNING}) AND o.state IN ('queued', 'running') AND o.lease_until >= ?
  LIMIT 1`;

function hasTables(db: DatabaseSync): boolean {
  const sql = "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN (?, ?)";
  return Number((db.prepare(sql).get('storage_moves', 'core_operations') as { n: number }).n) === 2;
}

/** The hold of a running move on this site's publishing, or null. */
export function publishingHoldIn(db: DatabaseSync, site: string, nowMs = Date.now()): PublishingHold | null {
  if (!hasTables(db)) return null;
  const row = db.prepare(HOLD_SQL).get(site, nowMs) as Record<string, unknown> | undefined;
  if (!row) return null;
  const paused = Number(row.pause_publishing) === 1;
  const switching = row.state === 'switching';
  return paused || switching ? { move: String(row.id), paused, switching } : null;
}

export function publishingHold(dbPath: string, site: string): Promise<PublishingHold | null> {
  return withMoveStore(dbPath, ({ db }) => publishingHoldIn(db, site));
}

/**
 * Throws PublishingHeldError while a move the owner paused publishing for runs. A switch alone is not
 * refused here: the switch waits for work that started before it (core makes new work wait for it).
 */
export async function refuseWhilePaused(dbPath: string, site: string): Promise<void> {
  const hold = await publishingHold(dbPath, site);
  if (hold?.paused) throw new PublishingHeldError(hold);
}
