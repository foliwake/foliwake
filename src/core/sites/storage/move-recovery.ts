// Recovery of a `site.move-storage` whose process is gone: its move row is marked failed with the fixed
// interrupted text, so the owner sees it stopped and Resume goes on from the row. The publishing the move
// held is already open again (a hold needs a running operation).
import { settleInterrupted } from '../../../operations/storage-move/move-runs.js';
import { withMoveStore } from '../../../operations/storage-move/move-store.js';
import { storageError } from './errors.js';

export async function settleInterruptedMove(dbPath: string, siteId: string, operation: string): Promise<boolean> {
  const { code, message } = storageError('STORAGE_MOVE_INTERRUPTED');
  return withMoveStore(dbPath, ({ db }) => {
    const step = (db
      .prepare('SELECT step FROM storage_moves WHERE site = ? AND last_operation = ?')
      .get(siteId, operation)?.step ?? 'copy') as 'copy' | 'verify' | 'switch' | 'caches';
    const error = { step, code, message, at: new Date().toISOString(), attempts: 1 };
    return settleInterrupted(db, siteId, operation, error);
  });
}

const FENCED_SQL = `SELECT 1 FROM storage_moves WHERE site = ? AND fenced_at IS NOT NULL AND committed_at IS NULL
  AND state IN ('switching', 'stopped', 'failed')`;

/**
 * Whether the engine's own recovery is refused because a storage move of the site stopped between its fence
 * and its commit: the state is bound to the new storage, the settings still name the old one. Nothing can
 * write then (that is the fence); resuming the move commits it.
 */
export async function movePausesEngine(code: string, site: { id: string; dbPath: string }): Promise<boolean> {
  if (code !== 'SITE_STATE_CONFLICT') return false;
  return withMoveStore(site.dbPath, ({ db }) => db.prepare(FENCED_SQL).get(site.id) !== undefined);
}
