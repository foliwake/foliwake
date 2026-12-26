// Validation receipts (file-layer §6.2, §9.1): `file-facts/v1/<sha256>.json` says which formats a stored object's
// bytes passed, and with which version of the engine's checks. The batch check trusts a receipt, not the mere
// presence of an object: an object without a matching receipt is checked before it is relied on. A receipt is a
// cache of a pure function of the bytes: losing it costs a check again, nothing else.
//
// One record per hash lists every format the bytes passed (the same bytes may be a `.json` and a `.txt` file of the
// `text` kind); a second format is added over the token read (putIfMatch), the first written create-only.
// Deviation from §6.2, which shows one `checked` object: a list, for that reason. A format whose check finds facts (an
// image's dimensions, src/files/facts.ts) keeps them in its entry.
import { isDeepStrictEqual } from 'node:util';

import { StoreError } from '../../store/errors.js';
import type { Store } from '../../store/types.js';
import type { FileFacts, ImageFacts } from '../facts.js';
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
  /** What the check found that the bytes fix; absent for a format whose check finds none. */
  facts?: FileFacts;
}

export interface Receipt {
  version: 1;
  sha256: string;
  bytes: number;
  checked: CheckedAs[];
}

export const receiptKey = (sha256: string): string => `file-facts/v1/${sha256}.json`;

const formatName = (file: DeclaredFile): string => file.format.ext.slice(1);

const entryOf = (receipt: Receipt, file: DeclaredFile): CheckedAs | undefined =>
  Array.isArray(receipt.checked)
    ? receipt.checked.find((entry) => entry.format === formatName(file) && entry.checker === FORMAT_CHECKS_VERSION)
    : undefined;

// A receipt covers a check of the file's format at the current version, and holds the facts the check just found:
// facts that differ, are malformed or missing are written again.
const covers = (receipt: Receipt, file: DeclaredFile, facts?: FileFacts): boolean => {
  if (receipt.sha256 !== file.sha256 || receipt.bytes !== file.bytes) return false;
  const entry = entryOf(receipt, file);
  return entry !== undefined && (facts === undefined || isDeepStrictEqual(entry.facts, facts));
};

/** Whether the store holds a receipt that the file's bytes passed its format's current check. */
export async function hasReceipt(store: Store, file: DeclaredFile): Promise<boolean> {
  const found = await readRecord<Receipt>(store, receiptKey(file.sha256));
  return found !== null && covers(found.value, file);
}

/** The dimensions the check of a stored image found, as its receipt keeps them; null without a receipt of its format. */
export async function imageFactsOf(store: Store, file: { sha256: string; ext: string }): Promise<ImageFacts | null> {
  const found = await readRecord<Receipt>(store, receiptKey(file.sha256));
  const checked = Array.isArray(found?.value.checked) ? found.value.checked : [];
  return checked.find((entry) => entry.format === file.ext)?.facts?.image ?? null;
}

const checkedNow = (file: DeclaredFile, facts?: FileFacts): CheckedAs => ({
  format: formatName(file),
  checker: FORMAT_CHECKS_VERSION,
  ...(facts === undefined ? {} : { facts }),
});

// The receipt with this format added (an older version of its check replaced).
function withFormat(receipt: Receipt, file: DeclaredFile, facts?: FileFacts): Receipt {
  const others = receipt.checked.filter((entry) => entry.format !== formatName(file));
  return { ...receipt, checked: [...others, checkedNow(file, facts)] };
}

/**
 * Records that the file's bytes passed its format's check, with the facts the check found. Called only after the
 * object is visible with those bytes. Two writers at once: the loser reads again and adds its format, a few times at
 * most.
 */
export async function writeReceipt(store: Store, file: DeclaredFile, facts?: FileFacts): Promise<void> {
  const key = receiptKey(file.sha256);
  for (let attempt = 0; attempt < 5; attempt++) {
    const found = await readRecord<Receipt>(store, key);
    if (found === null) {
      const fresh: Receipt = { version: 1, sha256: file.sha256, bytes: file.bytes, checked: [checkedNow(file, facts)] };
      if (await createRecord(store, key, fresh)) return;
      continue;
    }
    if (covers(found.value, file, facts)) return;
    if (await replaceRecord(store, key, withFormat(found.value, file, facts), found.token)) return;
  }
  // Losing every round only means the receipt is written later, by the next check of the object. Facts, though, are
  // what the caller reports as found: without them in the receipt it may not answer as if they were.
  if (facts !== undefined) await requireFacts(store, file, facts);
}

/** The receipt at `key` when it is one of the bytes its key names; null for none, or a record that is not one. */
export async function receiptOf(store: Store, key: string): Promise<Receipt | null> {
  const receipt = (await readRecord<Receipt>(store, key))?.value;
  if (!receipt || receiptKey(receipt.sha256) !== key || !Array.isArray(receipt.checked)) return null;
  return receipt;
}

/** The checks of two receipts of the same bytes, each format once: the newer check, else the one that is there. */
function mergedChecks(there: readonly CheckedAs[], more: readonly CheckedAs[]): CheckedAs[] {
  const newer = more.filter((entry) => {
    const known = there.find(({ format }) => format === entry.format);
    return known === undefined || known.checker < entry.checker;
  });
  return [...there.filter(({ format }) => !newer.some((entry) => entry.format === format)), ...newer];
}

/**
 * Adds the checks of `receipt` to the one a store has of the same bytes, whoever writes it meanwhile. A receipt of
 * other bytes there is left alone: one of the two is wrong, and the next check of the object tells.
 */
export async function mergeReceipt(store: Store, receipt: Receipt): Promise<void> {
  const key = receiptKey(receipt.sha256);
  for (let attempt = 0; attempt < 5; attempt++) {
    const found = await readRecord<Receipt>(store, key);
    if (found === null) {
      if (await createRecord(store, key, receipt)) return;
      continue;
    }
    const there = found.value;
    if (there.sha256 !== receipt.sha256 || there.bytes !== receipt.bytes || !Array.isArray(there.checked)) return;
    const checked = mergedChecks(there.checked, receipt.checked);
    if (isDeepStrictEqual(checked, there.checked)) return;
    if (await replaceRecord(store, key, { ...there, checked }, found.token)) return;
  }
  throw new StoreError('unavailable', `the receipt of ${receipt.sha256} kept changing`);
}

async function requireFacts(store: Store, file: DeclaredFile, facts: FileFacts): Promise<void> {
  const found = await readRecord<Receipt>(store, receiptKey(file.sha256));
  if (found !== null && covers(found.value, file, facts)) return;
  throw new StoreError('unavailable', `the receipt of ${file.sha256} kept changing; send the file again`);
}
