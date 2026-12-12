// The storage key of a stored data file (contract §3.1): the only place a key is made from an entry's
// `metadata.files` record, which names no key so that a preview entry and its live copy are the same record.
import type { KeyPrefix } from './records.js';

/** `<channel prefix>media/<sha256>.<ext>`: where a data file or a companion file is stored. */
export function dataKey(prefix: KeyPrefix, sha256: string, ext: string): string {
  return `${prefix}media/${sha256}.${ext}`;
}
