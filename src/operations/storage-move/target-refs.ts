// Refs of the new storage that the current storage no longer has, removed in the final pass under the
// site's locks: a branch closed since an earlier attempt copied its ref, or a ref the site's own earlier
// copy still held. A write-once object the current storage lost is never "removed": the switch refuses.
import { isMutableKey } from '@foliwake/versioned-repository/foliwake-records';

import { type Row } from './move-ledger-rows.js';
import { MoveError, type Place, SOURCE_OBJECT_MISSING, isMovedKey } from './records.js';
import { REF_DELETED, recordRefWrite } from './ref-writes.js';
import type { MoveContext } from './run-types.js';

/**
 * Where refs live: a listing of these prefixes finds every mutable key a move copies. The others are no objects to copy
 * (records.ts isMovedKey): upload records, and the root of the media catalog, which the switch writes itself.
 */
export const REF_PREFIXES = ['refs/', 'history/', 'branches/', 'branch-hosts/'];

/** The refs a place holds now (keys only), by listing their prefixes. */
export async function refKeysOf(place: Place): Promise<string[]> {
  const keys: string[] = [];
  for (const prefix of REF_PREFIXES) {
    for await (const page of place.admin.list({ prefix })) {
      keys.push(...page.filter((item) => isMutableKey(item.key) && isMovedKey(item.key)).map((item) => item.key));
    }
  }
  return keys;
}

const VANISHED_SQL = `SELECT key, mutable FROM storage_move_objects WHERE move_id = ?
  AND pass < (SELECT last_pass FROM storage_moves WHERE id = ?) ORDER BY key`;
const CURRENT_SQL = `SELECT 1 FROM storage_move_objects WHERE move_id = ? AND key = ?
  AND pass = (SELECT last_pass FROM storage_moves WHERE id = ?)`;

/** Forgets refs the last listing no longer had; a write-once object that vanished stops the switch. */
async function forgetVanished(context: MoveContext): Promise<void> {
  const { store, run } = context;
  const rows = store.db.prepare(VANISHED_SQL).all(run.id, run.id) as Row[];
  for (const row of rows) {
    if (Number(row.mutable) !== 1) {
      const message = 'A file of the current storage disappeared during the move; nothing was switched.';
      throw new MoveError(SOURCE_OBJECT_MISSING, message);
    }
    await store.ledger.forget(run.id, String(row.key));
  }
}

/** The refs of the new storage that the last listing of the current storage does not have. */
async function staleTargetRefs(context: MoveContext): Promise<string[]> {
  const { store, run, to } = context;
  const current = store.db.prepare(CURRENT_SQL);
  return (await refKeysOf(to)).filter((key) => !current.get(run.id, key, run.id));
}

/** A move back records the old copy's refs it deletes, before it deletes them: a cancel may put them back. */
function recordDeletions({ run, store }: MoveContext, keys: readonly string[]): void {
  if (!run.ontoPrevious) return;
  for (const key of keys) recordRefWrite(store.db, run.id, key, REF_DELETED);
}

/** Removes from the new storage every ref the current storage does not have now. */
export async function dropStaleRefs(context: MoveContext): Promise<number> {
  await forgetVanished(context);
  const stale = await staleTargetRefs(context);
  recordDeletions(context, stale);
  if (stale.length > 0) await context.to.admin.remove(stale);
  return stale.length;
}
