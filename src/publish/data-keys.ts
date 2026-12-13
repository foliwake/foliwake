// The storage key of a stored data file (contract §3.1): the only place a key is made from an entry's
// `metadata.files` record, which names no key so that a preview entry and its live copy are the same record.
// (Entries of previews made before media keys were shared list `preview/media/…`: contract §2.)

/** `media/<sha256>.<ext>`: where a data file or a companion file is stored, for preview and live alike. */
export function dataKey(sha256: string, ext: string): string {
  return `media/${sha256}.${ext}`;
}
