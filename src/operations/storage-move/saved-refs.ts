// The refs of a site's kept old copy, saved before a move back writes into it, and put back when that move
// is cancelled. A move back copies the current refs over the old copy's own in its final pass, and drops
// the ones the site no longer has; a cancel puts every saved ref back as it was, so the old copy is again
// exactly the copy the site left (with its own refs pointing at its own releases).
//
// The refs are read once per move, before the move writes anything into the old copy, and kept with their
// content type in `storage_move_saved_refs`; one transaction records them all and marks the move.
import type { DatabaseSync } from 'node:sqlite';

import { inTransaction } from '../../shared/sqlite-transaction.js';
import { type Row, now, run } from './move-ledger-rows.js';
import type { Place } from './records.js';
import { refKeysOf } from './target-refs.js';
import { sha256Of } from './transfer.js';

interface SavedRef {
  key: string;
  body: Buffer;
  contentType: string | null;
}

const SAVED_SQL = 'SELECT refs_saved_at FROM storage_moves WHERE id = ?';
const SAVE_SQL =
  'INSERT OR REPLACE INTO storage_move_saved_refs (move_id, key, body, content_type) VALUES (?, ?, ?, ?)';
const LIST_SQL = 'SELECT key, body, content_type FROM storage_move_saved_refs WHERE move_id = ? ORDER BY key';

const savedAlready = (db: DatabaseSync, moveId: string): boolean =>
  Boolean((db.prepare(SAVED_SQL).get(moveId) as Row | undefined)?.refs_saved_at);

async function readRefs(place: Place): Promise<SavedRef[]> {
  const refs: SavedRef[] = [];
  for (const key of await refKeysOf(place)) {
    const got = await place.store.get(key);
    if (got.status === 'ok') refs.push({ key, body: got.body, contentType: got.contentType ?? null });
  }
  return refs;
}

/** Saves the refs the old copy holds, once per move; answers how many (0 when saved before). */
export async function saveTargetRefs(db: DatabaseSync, moveId: string, target: Place): Promise<number> {
  if (savedAlready(db, moveId)) return 0;
  const refs = await readRefs(target);
  inTransaction(db, () => {
    for (const ref of refs) run(db, SAVE_SQL, moveId, ref.key, ref.body, ref.contentType);
    run(db, 'UPDATE storage_moves SET refs_saved_at = ?, updated_at = ? WHERE id = ?', now(), now(), moveId);
  });
  return refs.length;
}

function savedRefs(db: DatabaseSync, moveId: string): SavedRef[] {
  return (db.prepare(LIST_SQL).all(moveId) as Row[]).map((row) => ({
    key: String(row.key),
    body: Buffer.from(row.body as Uint8Array),
    contentType: row.content_type === null ? null : String(row.content_type),
  }));
}

/** Puts one saved ref back: written when it is gone, replaced at its token when it differs. */
async function putBack(target: Place, ref: SavedRef): Promise<boolean> {
  const contentType = ref.contentType ?? undefined;
  const got = await target.store.get(ref.key);
  if (got.status !== 'ok') {
    const put = await target.store.putCreateOnly(ref.key, ref.body, contentType);
    if (put.status !== 'created') throw new Error(`a ref of the old copy appeared while it was put back: ${ref.key}`);
    return true;
  }
  if (sha256Of(got.body) === sha256Of(ref.body)) return false;
  const put = await target.store.putIfMatch(ref.key, ref.body, got.token, contentType);
  if (put.status !== 'ok') throw new Error(`a ref of the old copy changed while it was put back: ${ref.key}`);
  return true;
}

/**
 * Puts every saved ref of the move back into the old copy; answers how many were changed. `beforeWrite`
 * runs before each one (it stops a run that is no longer the cancel's).
 */
export async function restoreTargetRefs(
  db: DatabaseSync,
  moveId: string,
  target: Place,
  beforeWrite: () => void,
): Promise<number> {
  let changed = 0;
  for (const ref of savedRefs(db, moveId)) {
    beforeWrite();
    if (await putBack(target, ref)) changed += 1;
  }
  return changed;
}
