// Writes that never lose bytes: FileHandle.write may write fewer bytes than asked; this writes the rest, and a
// write that makes no progress is an error, not a shorter file.
import type { FileHandle } from 'node:fs/promises';

/** The part of FileHandle a write needs (tests pass a handle that writes a few bytes at a time). */
export type Writable = Pick<FileHandle, 'write'>;

export async function writeAll(handle: Writable, bytes: Uint8Array): Promise<void> {
  let done = 0;
  while (done < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, done, bytes.length - done);
    if (bytesWritten <= 0) throw new Error('a write made no progress');
    done += bytesWritten;
  }
}
