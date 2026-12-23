// The store keys of the catalog journal (docs/contracts/media-catalog.md §2). Only `epoch.json` is replaced in place
// (a mutable key, packages/versioned-repository mutable-keys.ts); every entry is written once. The head of an epoch is
// reserved: registered as mutable, written and read by nothing yet.

export const CATALOG_PREFIX = 'catalog/v1/';
export const EPOCH_KEY = `${CATALOG_PREFIX}epoch.json`;

const SEQ_DIGITS = 12;

/** The key of entry `seq` under `epoch`: `catalog/v1/journal/<epoch>/<seq, 12 digits>.json`. */
export function entryKey(epoch: string, seq: number): string {
  return `${CATALOG_PREFIX}journal/${epoch}/${String(seq).padStart(SEQ_DIGITS, '0')}.json`;
}

/** The reserved key of the head of `epoch`: nothing writes or reads it yet (contract §2). */
export function headKey(epoch: string): string {
  return `${CATALOG_PREFIX}journal/${epoch}/head.json`;
}
