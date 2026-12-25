// The sweep after the commit: the old storage is listed once more. A write-once object a writer outside the
// site's locks still put there is copied and checked (the pages it belongs to are served from the new
// storage). One larger than a move copies stays behind with a warning: the site is switched already, and no page
// names it, since every writer of a release held the locks. A ref that appeared, changed or went there after the
// final pass cannot be carried over safely (the new storage has its own refs by now): it is a warning and a log line.
// The ledger keeps the refs as the final pass copied them (the sweep lists write-once keys only), so a resumed sweep
// compares the same.
// Then the run waits until the site's settings, read again, name the new storage.
import type { DatabaseSync } from 'node:sqlite';

import { isMutableKey } from '@foliwake/versioned-repository/foliwake-records';

import type { BucketObject } from '../../store/bucket-admin.js';
import { copyPass, forEachChunk } from './copy.js';
import { type Row } from './move-ledger-rows.js';
import { OBJECT_LIMIT, isMovedKey } from './records.js';
import { refKeysOf } from './target-refs.js';
import { isCatalogKey } from './protected-keys.js';
import { moveReceipts } from './receipts.js';
import { addWarning } from './move-runs.js';
import type { MoveContext } from './run-types.js';
import { sha256Of } from './transfer.js';
import { verifyPass } from './verify.js';

const COPIED_REFS_SQL = `SELECT key, sha256 FROM storage_move_objects
  WHERE move_id = ? AND mutable = 1 AND state = 'verified' AND sha256 IS NOT NULL`;

/** The refs as the final pass copied them: key and SHA-256. */
function copiedRefs(db: DatabaseSync, moveId: string): Map<string, string> {
  const rows = db.prepare(COPIED_REFS_SQL).all(moveId) as Row[];
  return new Map(rows.map((row) => [String(row.key), String(row.sha256)]));
}

/** Refs of the old storage that are not what the final pass copied: new ones, changed ones, gone ones. */
async function changedRefs(context: MoveContext, copied: Map<string, string>): Promise<string[]> {
  const now = await refKeysOf(context.from);
  const changed = now.filter((key) => !copied.has(key));
  for (const [key, sha256] of copied) {
    const got = await context.from.store.get(key);
    if (got.status !== 'ok' || sha256Of(got.body) !== sha256) changed.push(key);
  }
  return changed;
}

/** A write-once object of the site's pages; late entries of the media catalog are not copied but quarantined. */
const isLateFile = (key: string): boolean => isMovedKey(key) && !isMutableKey(key) && !isCatalogKey(key);

async function* writeOnceOnly(pages: AsyncIterable<BucketObject[]>): AsyncGenerator<BucketObject[]> {
  for await (const page of pages) {
    const kept = page.filter((item) => isLateFile(item.key));
    if (kept.length > 0) yield kept;
  }
}

/** Takes the objects too large to copy off the ledger's work, warns about them and answers how many they are. */
async function leaveLargeObjects({ store, run, ports }: MoveContext): Promise<number> {
  const left: string[] = [];
  await forEachChunk(store.ledger, run.id, 'listed', async (rows) => {
    for (const { key } of rows.filter((row) => row.size > OBJECT_LIMIT)) {
      await store.ledger.forget(run.id, key);
      left.push(key);
    }
    return false;
  });
  if (left.length === 0) return 0;
  ports.log(`storage move ${run.id}: too large to copy, left in the old storage: ${left.join(', ')}`);
  const message = 'A large file reached the old storage after the switch and was not copied; add it again.';
  addWarning(store.db, run.id, { code: 'STORAGE_MOVE_LATE_LARGE_FILE', message });
  return left.length;
}

/** Copies what reached the old storage after the switch; warns about refs that changed there. */
export async function sweep(context: MoveContext): Promise<void> {
  const { store, run, from, to, ports } = context;
  ports.progress('switch', 'switch: checking the old storage for late changes');
  const refs = copiedRefs(store.db, run.id);
  const delta = await store.ledger.recordListing(run.id, writeOnceOnly(from.admin.list()));
  const late = delta.added - (await leaveLargeObjects(context));
  const all = { ...context.pass, shouldStop: undefined };
  await copyPass(store.ledger, run.id, from, to, { ...all, mutable: 'skip' });
  await verifyPass(store.ledger, run.id, from, to, all);
  await moveReceipts(context);
  await context.catalog.keepLate();
  if (late > 0) ports.log(`storage move ${run.id}: ${late} late file(s) copied after the switch`);
  const changed = await changedRefs(context, refs);
  if (changed.length > 0) {
    ports.log(`storage move ${run.id}: refs changed in the old storage after the switch: ${changed.join(', ')}`);
    const message = 'Something was written to the old storage after the switch; check live and preview now.';
    addWarning(store.db, run.id, { code: 'STORAGE_MOVE_LATE_WRITE', message });
  }
  if (!(await ports.settingsFollow())) {
    const message = 'A service of this server may still use the old storage until it reloads its sites.';
    addWarning(store.db, run.id, { code: 'STORAGE_MOVE_SETTINGS_LAG', message });
  }
}
