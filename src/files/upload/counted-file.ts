// A file of the spool being written, where every byte is told once the disk has taken it (disk-reservations.ts counts
// them): a stream alone says when a byte was accepted, which may be long before.
import fs, { type WriteStream, createWriteStream } from 'node:fs';

type Wrote = (error: NodeJS.ErrnoException | null, bytes: number, data: never) => void;

/** `done`, which also tells the bytes of a write that succeeded. */
const telling =
  (done: Wrote, wrote: (bytes: number) => void): Wrote =>
  (error, bytes, data) => {
    if (error === null || error === undefined) wrote(bytes);
    done(error, bytes, data);
  };

/** Opens an existing file for writing (`r+`: it is never created); `wrote`: so many more bytes are on the disk. */
export function countedWriteStream(file: string, wrote: (bytes: number) => void): WriteStream {
  const write = (fd: number, data: Uint8Array, offset: number, length: number, at: number | null, done: Wrote) =>
    fs.write(fd, data, offset, length, at, telling(done, wrote) as never);
  const writev = (fd: number, data: Uint8Array[], at: number | null, done: Wrote) =>
    fs.writev(fd, data, at, telling(done, wrote) as never);
  return createWriteStream(file, { flags: 'r+', fs: { open: fs.open, close: fs.close, write, writev } as never });
}
