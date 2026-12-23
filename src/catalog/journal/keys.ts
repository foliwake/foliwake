// The store keys of the catalog journal (docs/contracts/media-catalog.md §2). Only `epoch.json` and the heads are
// replaced in place (mutable keys, packages/versioned-repository mutable-keys.ts); every entry is written once.

export const CATALOG_PREFIX = 'catalog/v1/';
export const EPOCH_KEY = `${CATALOG_PREFIX}epoch.json`;

const SEQ_DIGITS = 12;

/** The key of entry `seq` under `epoch`: `catalog/v1/journal/<epoch>/<seq, 12 digits>.json`. */
export function entryKey(epoch: string, seq: number): string {
  return `${CATALOG_PREFIX}journal/${epoch}/${String(seq).padStart(SEQ_DIGITS, '0')}.json`;
}

/** The key of the head of `epoch`: a hint of where its newest entry is. */
export function headKey(epoch: string): string {
  return `${CATALOG_PREFIX}journal/${epoch}/head.json`;
}
