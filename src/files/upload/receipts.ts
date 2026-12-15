// Validation receipts (file-layer §6.2, §9.1): `file-facts/v1/<sha256>.json` says which formats a stored object's
// bytes passed, and with which version of the engine's checks. The batch check trusts a receipt, not the mere
// presence of an object: an object without a matching receipt is checked before it is relied on. A receipt is a
// cache of a pure function of the bytes: losing it costs a check again, nothing else.
//
// One record per hash lists every format the bytes passed (the same bytes may be a `.json` and a `.txt` file of the
// `text` kind); a second format is added over the token read (putIfMatch), the first written create-only.
// Deviation from §6.2, which shows one `checked` object: a list, for that reason.
import type { Store } from '../../store/types.js';
import type { DeclaredFile } from './declared.js';
import { createRecord, readRecord, replaceRecord } from './store-json.js';

/**
 * The version of the engine's format checks. Raised when a check becomes stricter, so that older receipts no longer
 * count and their objects are checked again.
 */
export const FORMAT_CHECKS_VERSION = 1;

/** One format the bytes passed. */
export interface CheckedAs {
  /** The format's extension without the dot: `mp3`. */
  format: string;
  checker: number;
}

export interface Receipt {
  version: 1;
  sha256: string;
  bytes: number;
  checked: CheckedAs[];
}

export const receiptKey = (sha256: string): string => `file-facts/v1/${sha256}.json`;

const formatName = (file: DeclaredFile): string => file.format.ext.slice(1);

const covers = (receipt: Receipt, file: DeclaredFile): boolean =>
  receipt.sha256 === file.sha256 &&
  receipt.bytes === file.bytes &&
  Array.isArray(receipt.checked) &&
  receipt.checked.some((entry) => entry.format === formatName(file) && entry.checker === FORMAT_CHECKS_VERSION);

/** Whether the store holds a receipt that the file's bytes passed its format's current check. */
export async function hasReceipt(store: Store, file: DeclaredFile): Promise<boolean> {
  const found = await readRecord<Receipt>(store, receiptKey(file.sha256));
  return found !== null && covers(found.value, file);
}

const checkedNow = (file: DeclaredFile): CheckedAs => ({ format: formatName(file), checker: FORMAT_CHECKS_VERSION });

// The receipt with this format added (an older version of its check replaced).
function withFormat(receipt: Receipt, file: DeclaredFile): Receipt {
  const others = receipt.checked.filter((entry) => entry.format !== formatName(file));
  return { ...receipt, checked: [...others, checkedNow(file)] };
}

/**
 * Records that the file's bytes passed its format's check. Called only after the object is visible with those
 * bytes. Two writers at once: the loser reads again and adds its format, a few times at most.
 */
export async function writeReceipt(store: Store, file: DeclaredFile): Promise<void> {
  const key = receiptKey(file.sha256);
  for (let attempt = 0; attempt < 5; attempt++) {
    const found = await readRecord<Receipt>(store, key);
    if (found === null) {
      const fresh: Receipt = { version: 1, sha256: file.sha256, bytes: file.bytes, checked: [checkedNow(file)] };
      if (await createRecord(store, key, fresh)) return;
      continue;
    }
    if (covers(found.value, file)) return;
    if (await replaceRecord(store, key, withFormat(found.value, file), found.token)) return;
  }
  // Losing every round only means the receipt is written later, by the next check of the object.
}
