// A file that a dev server checked, told from any other by its open handle: the same one, not written to since. Whoever
// hashes a file and sends it does both through one handle, so what is sent is what was hashed, whatever is put at its
// path meanwhile. The identity saves the many range requests of one playback from reading the whole file again.
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';

/** What changes when the contents of a file do: another file at the path, or the same one written to. */
export const identityOf = ({ dev, ino, size, mtimeMs, ctimeMs }: Stats): string =>
  [dev, ino, size, mtimeMs, ctimeMs].join(':');

/** The SHA-256 of the open file's first `size` bytes, read in chunks and never past them; null when it holds fewer. */
export async function sha256OfHandle(handle: FileHandle, size: number): Promise<string | null> {
  const hasher = createHash('sha256');
  let read = 0;
  if (size > 0) {
    for await (const chunk of handle.createReadStream({ start: 0, end: size - 1, autoClose: false })) {
      read += (chunk as Buffer).length;
      hasher.update(chunk as Buffer);
    }
  }
  return read === size ? hasher.digest('hex') : null;
}
