// The refs of a site's kept old copy, saved before a move back writes into it, and put back when that move
// is cancelled. A move back copies the current refs over the old copy's own in its final pass, and drops
// the ones the site no longer has (each recorded right before it is sent, ./ref-writes.ts); a cancel puts a
// saved ref back only over what the move did there, so the old copy is again the copy the site left, and a
// ref someone else wrote since (a later move back made the copy live again) is never overwritten.
//
// The refs are read once per move, before the move writes anything into the old copy, and kept with their
// content type in `storage_move_saved_refs`; one transaction records them all and marks the move.
import type { DatabaseSync } from 'node:sqlite';

import { inTransaction } from '../../shared/sqlite-transaction.js';
import { type Row, now, run } from './move-ledger-rows.js';
import type { Place } from './records.js';
import { refKeysOf } from './target-refs.js';
import { REF_DELETED, refWritesOf } from './ref-writes.js';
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

type PutBack = 'restored' | 'same' | 'changed';

interface Restore {
  db: DatabaseSync;
  moveId: string;
  target: Place;
  /** Runs right before each write is sent, with no wait between them (it stops a run that lost the cancel). */
  beforeWrite: () => void;
}

/**
 * Puts one saved ref back, only over what this move did there: a body it wrote (compared by SHA-256, then
 * replaced at the token just read), or a deletion of its own. A ref anyone else wrote since is `changed` and
 * left alone.
 */
async function putBack({ db, moveId, target, beforeWrite }: Restore, ref: SavedRef): Promise<PutBack> {
  const contentType = ref.contentType ?? undefined;
  await savedRefTestHooks.beforeRestore?.(ref.key);
  const wrote = refWritesOf(db, moveId, ref.key);
  const got = await target.store.get(ref.key);
  if (got.status !== 'ok') {
    if (!wrote.has(REF_DELETED)) return 'changed';
    beforeWrite();
    const put = await target.store.putCreateOnly(ref.key, ref.body, contentType);
    return put.status === 'created' ? 'restored' : 'changed';
  }
  const now = sha256Of(got.body);
  if (now === sha256Of(ref.body)) return 'same';
  if (!wrote.has(now)) return 'changed';
  beforeWrite();
  const put = await target.store.putIfMatch(ref.key, ref.body, got.token, contentType);
  return put.status === 'ok' ? 'restored' : 'changed';
}

/** A test seam, never set by the engine: runs before each saved ref is read and put back. */
export const savedRefTestHooks: { beforeRestore?: (key: string) => void | Promise<void> } = {};

/**
 * Puts the saved refs of the move back into the old copy, each only over what the move wrote there; answers
 * how many were put back, and how many were left alone because someone else changed them since.
 */
export async function restoreTargetRefs(
  db: DatabaseSync,
  moveId: string,
  target: Place,
  beforeWrite: () => void,
): Promise<{ restored: number; changed: number }> {
  const counts = { restored: 0, changed: 0 };
  for (const ref of savedRefs(db, moveId)) {
    const done = await putBack({ db, moveId, target, beforeWrite }, ref);
    if (done !== 'same') counts[done] += 1;
  }
  return counts;
}
