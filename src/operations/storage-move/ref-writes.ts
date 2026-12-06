// What a move back did to the refs of the old copy it moves onto: the SHA-256 of each body it wrote at a ref,
// or that it deleted one, recorded right before the write is sent. A cancel puts a saved ref back only over
// what this move wrote there (./saved-refs.ts): a ref anyone else wrote since is left alone.
import type { DatabaseSync } from 'node:sqlite';

import type { Row } from './move-ledger-rows.js';

/** The mark of a ref the move deleted (it is never a SHA-256). */
export const REF_DELETED = 'deleted';

const RECORD_SQL = 'INSERT OR IGNORE INTO storage_move_ref_writes (move_id, key, sha256) VALUES (?, ?, ?)';
const WROTE_SQL = 'SELECT sha256 FROM storage_move_ref_writes WHERE move_id = ? AND key = ?';

/** Records a body (its SHA-256) the move is about to write at a ref, or REF_DELETED. */
export function recordRefWrite(db: DatabaseSync, moveId: string, key: string, sha256: string): void {
  db.prepare(RECORD_SQL).run(moveId, key, sha256);
}

/** What the move wrote at a ref (SHA-256s, or REF_DELETED). */
export function refWritesOf(db: DatabaseSync, moveId: string, key: string): Set<string> {
  return new Set((db.prepare(WROTE_SQL).all(moveId, key) as Row[]).map((row) => String(row.sha256)));
}
