// The store keys of the catalog journal (docs/contracts/media-catalog.md §2). Only the root, `epoch.json`, is replaced
// in place (a mutable key, packages/versioned-repository mutable-keys.ts); entries and genesis are written once.

export const CATALOG_PREFIX = 'catalog/v1/';
/** The root: epoch, opening, generation, state and tip of the journal. */
export const EPOCH_KEY = `${CATALOG_PREFIX}epoch.json`;
/** The founding identity of the journal, created once. */
export const GENESIS_KEY = `${CATALOG_PREFIX}genesis.json`;

const SEQ_DIGITS = 12;
/** The largest sequence number: the last one that fits in twelve digits. */
export const MAX_SEQ = 999_999_999_999;
/** The largest root generation: the largest safe integer. */
export const MAX_GENERATION = Number.MAX_SAFE_INTEGER;

/**
 * The key of entry `seq` under `epoch`: `catalog/v1/journal/<epoch>/<seq, 12 digits>.json`. No key is ever built for a
 * sequence below 1 or above the largest one.
 */
export function entryKey(epoch: string, seq: number): string {
  if (!Number.isSafeInteger(seq) || seq < 1 || seq > MAX_SEQ) {
    throw new RangeError(`No catalog entry has the sequence ${seq}.`);
  }
  return `${CATALOG_PREFIX}journal/${epoch}/${String(seq).padStart(SEQ_DIGITS, '0')}.json`;
}

/** Where a storage move keeps a late entry of the journal key `key`: by its sequence and the hash of its bytes. */
export function quarantineKey(key: string, digest: string): string {
  const seq = key.slice(key.lastIndexOf('/') + 1).replace(/\.json$/, '');
  return `${CATALOG_PREFIX}quarantine/${seq}-${digest.replace(/^sha256:/, '')}.json`;
}
