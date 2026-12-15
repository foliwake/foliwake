// What a check of a whole file in pieces reads (a `stream` format, check-format.ts): the bytes of one file at any
// offset, in bounded memory. The file may be on disk, in memory, in the parts of an upload or in the site's store.
// A source gives exactly the bytes asked for or throws: a short read is never passed on as the end of a file.
import type { FileHandle } from 'node:fs/promises';

/** Random access to the bytes of one file of `size` bytes. */
export interface ByteSource {
  readonly size: number;
  /** Exactly `length` bytes at `offset`; anything else is an error of the source, not a fault of the file. */
  read(offset: number, length: number): Promise<Uint8Array>;
}

/** A source that holds fewer bytes than its size: the file was cut while it was read. */
export class SourceCut extends Error {}

/** The bytes of one window of a `windowedSource`; two windows are held at once. */
const WINDOW_BYTES = 4 * 1024 * 1024;
const WINDOWS_HELD = 2;

function checkRange(size: number, offset: number, length: number): void {
  const isInside = offset >= 0 && length >= 0 && Number.isSafeInteger(offset + length) && offset + length <= size;
  if (!isInside) throw new RangeError(`a check read ${length} bytes at ${offset} of ${size}`);
}

/** A source over bytes held in memory. */
export function memorySource(bytes: Uint8Array): ByteSource {
  return {
    size: bytes.byteLength,
    async read(offset, length) {
      checkRange(bytes.byteLength, offset, length);
      return bytes.subarray(offset, offset + length);
    },
  };
}

/** A source over an open file of `size` bytes; the caller keeps the handle open and closes it. */
export function handleSource(handle: FileHandle, size: number): ByteSource {
  return {
    size,
    async read(offset, length) {
      checkRange(size, offset, length);
      const bytes = new Uint8Array(length);
      for (let filled = 0; filled < length;) {
        const { bytesRead } = await handle.read(bytes, filled, length - filled, offset + filled);
        if (bytesRead === 0) throw new SourceCut(`the file ends at byte ${offset + filled} of ${size}`);
        filled += bytesRead;
      }
      return bytes;
    },
  };
}

interface Window {
  start: number;
  bytes: Uint8Array;
}

/**
 * A source over reads that are slow to begin (a request to a store, a part file to open): it reads windows of
 * `windowBytes` and keeps the last two, so the many small reads of a check in file order cost few of them.
 */
export function windowedSource(
  size: number,
  readWindow: (offset: number, length: number) => Promise<Uint8Array>,
  windowBytes: number = WINDOW_BYTES,
): ByteSource {
  const held: Window[] = []; // the one used last is at the end

  async function load(start: number): Promise<Window> {
    const length = Math.min(windowBytes, size - start);
    const bytes = await readWindow(start, length);
    if (bytes.byteLength !== length) throw new SourceCut(`${bytes.byteLength} of ${length} bytes at ${start}`);
    return { start, bytes };
  }

  async function windowAt(offset: number): Promise<Window> {
    const start = Math.floor(offset / windowBytes) * windowBytes;
    const index = held.findIndex((window) => window.start === start);
    const window = index < 0 ? null : (held.splice(index, 1)[0] as Window);
    while (held.length >= WINDOWS_HELD) held.shift(); // let go before the next one is read
    const found = window ?? (await load(start));
    held.push(found);
    return found;
  }

  return {
    size,
    async read(offset, length) {
      checkRange(size, offset, length);
      const bytes = new Uint8Array(length);
      for (let filled = 0; filled < length;) {
        const window = await windowAt(offset + filled);
        const from = offset + filled - window.start;
        const piece = window.bytes.subarray(from, from + length - filled);
        bytes.set(piece, filled);
        filled += piece.byteLength;
      }
      return bytes;
    },
  };
}
