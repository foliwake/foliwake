// Recovery of a `site.move-storage` whose process is gone: the switch writes the site shows done are
// recorded on the move row first (a crash may have come between a write and its checkpoint), then the row
// is marked failed with the fixed interrupted text, so the owner sees where it stopped and Resume goes on
// from there. The publishing the move held is already open again (a hold needs a running operation).
import { type MoveRun, readRun, settleInterrupted } from '../../../operations/storage-move/move-runs.js';
import { withMoveStore } from '../../../operations/storage-move/move-store.js';
import { readStateBinding } from '../../../sites/binding-records.js';
import { storageError } from './errors.js';
import { factsOf, reconcileRun } from './move-reconcile.js';

interface RecoveredSite {
  id: string;
  dbPath: string;
  stateDir: string;
  storageTarget: string | null;
}

export async function settleInterruptedMove(site: RecoveredSite, operation: string): Promise<boolean> {
  const { code, message } = storageError('STORAGE_MOVE_INTERRUPTED');
  const binding = await readStateBinding(site.stateDir).catch(() => null);
  return withMoveStore(site.dbPath, ({ db }) => {
    const row = db
      .prepare('SELECT id FROM storage_moves WHERE site = ? AND last_operation = ?')
      .get(site.id, operation);
    const run = row ? (readRun(db, String(row.id)) as MoveRun) : null;
    if (!run) return false;
    reconcileRun(db, run, operation, factsOf(run, site.storageTarget, binding?.storage_target ?? null));
    const error = { step: run.step, code, message, at: new Date().toISOString(), attempts: 1 };
    return settleInterrupted(db, site.id, operation, error);
  });
}
