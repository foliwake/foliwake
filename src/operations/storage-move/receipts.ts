// Validation receipts in a storage move (docs/contracts/media-catalog.md §2.4, files-api.md "Records in the site's
// store"): a receipt says which formats the bytes of a hash passed, and for a large indexed file it is the only thing
// that accepts it. It moves with its bytes: the formats whose object this move copied and read back are added to the
// receipt the new storage has. It is no ledger object, since what is there afterwards is a merge and not a copy.
//
// Run before the switch without a lock, and again in the sweep for what was checked meanwhile. Each time the whole
// merge can run again: a receipt that says nothing new is not written.
import type { DatabaseSync } from 'node:sqlite';

import { type CheckedAs, type Receipt, mergeReceipt, receiptOf } from '../../files/upload/receipts.js';
import { runBounded } from './pool.js';
import { COPY_CONCURRENCY, RECEIPTS, isReceiptKey } from './records.js';
import type { MoveContext } from './run-types.js';
import { withRetries } from './transfer.js';

const VERIFIED_SQL = `SELECT 1 FROM storage_move_objects
  WHERE move_id = ? AND key = ? AND state = 'verified' AND sha256 = ? AND size = ?`;

/** Where the bytes of a format of a receipt are: a data file, or an original (src/files/key-class.ts). */
const keysOf = ({ sha256 }: Receipt, { format }: CheckedAs): string[] =>
  ['media', 'private'].map((folder) => `${folder}/${sha256}.${format}`);

/** The formats of a receipt whose object this move read back from the new storage as the bytes the receipt is about. */
function movedFormats(db: DatabaseSync, moveId: string, receipt: Receipt): CheckedAs[] {
  const isVerified = db.prepare(VERIFIED_SQL);
  const { sha256, bytes } = receipt;
  const isThere = (key: string) => isVerified.get(moveId, key, sha256, bytes) !== undefined;
  return receipt.checked.filter((entry) => keysOf(receipt, entry).some(isThere));
}

/** Adds the receipts of the current storage to the new one's, for the objects that are there. */
export async function moveReceipts(context: MoveContext): Promise<void> {
  const { store, run, from, to, pass } = context;
  const moveOne = async ({ key }: { key: string }): Promise<void> => {
    const receipt = await receiptOf(from.store, key);
    if (receipt === null) return;
    const checked = movedFormats(store.db, run.id, receipt);
    if (checked.length > 0) await mergeReceipt(to.store, { ...receipt, checked });
  };
  const bounds = { concurrency: pass.concurrency ?? COPY_CONCURRENCY, budgetBytes: Infinity, sizeOf: () => 1 };
  for await (const page of from.admin.list({ prefix: RECEIPTS })) {
    const receipts = page.filter(({ key }) => isReceiptKey(key));
    await runBounded(receipts, bounds, (item) => withRetries(() => moveOne(item), pass));
  }
}
