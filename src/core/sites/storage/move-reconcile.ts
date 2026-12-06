// Where a move's switch got, read from the site itself rather than from the move row's checkpoints: the
// state binding names the new storage once the fence is written, the site entry once the commit is. A crash
// between such a write and its checkpoint leaves the row behind the site; recovery and the next run go by
// what the site says.
import { markRun, type MoveRun, UNFINISHED_STATES } from '../../../operations/storage-move/move-runs.js';
import { withMoveStore } from '../../../operations/storage-move/move-store.js';
import { readStateBinding } from '../../../sites/binding-records.js';
import type { DatabaseSync } from 'node:sqlite';
import type { CoreRuntime } from '../../runtime.js';

export interface SwitchFacts {
  /** The state binding names the new storage (or the entry does: the fence came first). */
  fenced: boolean;
  /** The site entry names the new storage. */
  committed: boolean;
}

/** The switch facts, from the storage the settings name and the one the state binding names. */
export function factsOf(run: MoveRun, settingsTarget: string | null, bindingTarget: string | null): SwitchFacts {
  const committed = settingsTarget === run.toTarget;
  return { committed, fenced: committed || bindingTarget === run.toTarget };
}

/** What the site's entry and state binding say about the move's switch now. */
export async function switchFacts(runtime: CoreRuntime, run: MoveRun): Promise<SwitchFacts> {
  const settings = await runtime.siteSettings(run.site);
  const binding = await readStateBinding(settings.stateDir).catch(() => null);
  return factsOf(run, settings.storageTarget, binding?.storage_target ?? null);
}

/** Records the switch writes the site shows done that the row has not recorded (`operation` holds it). */
export function reconcileRun(db: DatabaseSync, run: MoveRun, operation: string, facts: SwitchFacts): void {
  if (facts.fenced && !run.fencedAt) markRun(db, run.id, operation, 'fenced');
  if (facts.committed && !run.committedAt) markRun(db, run.id, operation, 'committed');
}

const IN_UNFINISHED = UNFINISHED_STATES.map((state) => `'${state}'`).join(', ');
const BETWEEN_SQL = `SELECT 1 FROM storage_moves WHERE site = ? AND from_target = ? AND to_target = ?
  AND state IN (${IN_UNFINISHED})`;

/**
 * Whether the engine's own recovery is refused because an unfinished storage move of the site stopped
 * between its fence and its commit: the state binding names the move's new storage while the settings still
 * name its old one (whatever the row recorded). Nothing can write then (that is the fence); resuming the move
 * commits it.
 */
export async function moveFencedOnly(
  code: string,
  site: { id: string; dbPath: string; stateDir: string; storageTarget: string | null },
): Promise<boolean> {
  if (code !== 'SITE_STATE_CONFLICT' || site.storageTarget === null) return false;
  const binding = await readStateBinding(site.stateDir).catch(() => null);
  if (!binding || binding.site !== site.id) return false;
  const args = [site.id, site.storageTarget, binding.storage_target] as const;
  return withMoveStore(site.dbPath, ({ db }) => db.prepare(BETWEEN_SQL).get(...args) !== undefined);
}
