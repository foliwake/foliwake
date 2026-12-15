// What a check of a whole file in pieces reads (a `stream` format, check-format.ts): the bytes of one file at any
// offset, in bounded memory. The file may be on disk, in memory, in the parts of an upload or in the site's store.
// A source fills the caller's buffer or throws: a short read is never passed on as the end of a file, and the caller
// owns the bytes, so it can hand the buffer to a check thread without a copy (check-pool/).
import type { FileHandle } from 'node:fs/promises';

/** Random access to the bytes of one file of `size` bytes. */
export interface ByteSource {
  readonly size: number;
  /**
   * Fills `target` with the bytes at `offset`; when it cannot, that is an error of the source, not of the file. When
   * `signal` aborts, the read settles: what it waits for (a store's answer) is cancelled.
   */
  readInto(offset: number, target: Uint8Array, signal?: AbortSignal): Promise<void>;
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
    async readInto(offset, target) {
      checkRange(bytes.byteLength, offset, target.byteLength);
      target.set(bytes.subarray(offset, offset + target.byteLength));
    },
  };
}

/** A source over an open file of `size` bytes; the caller keeps the handle open and closes it. */
export function handleSource(handle: FileHandle, size: number): ByteSource {
  return {
    size,
    async readInto(offset, target) {
      checkRange(size, offset, target.byteLength);
      let filled = 0;
      while (filled < target.byteLength) {
        const { bytesRead } = await handle.read(target, filled, target.byteLength - filled, offset + filled);
        if (bytesRead === 0) throw new SourceCut(`the file ends at byte ${offset + filled} of ${size}`);
        filled += bytesRead;
      }
    },
  };
}

/** A source over pieces that arrive in order for a range: the parts of an upload, a store's stream. */
export function streamedSource(
  size: number,
  open: (offset: number, length: number, signal?: AbortSignal) => AsyncIterable<Uint8Array>,
): ByteSource {
  return {
    size,
    async readInto(offset, target, signal) {
      checkRange(size, offset, target.byteLength);
      let filled = 0;
      for await (const piece of open(offset, target.byteLength, signal)) {
        signal?.throwIfAborted();
        if (filled + piece.byteLength > target.byteLength) throw new Error(`more bytes than asked for at ${offset}`);
        target.set(piece, filled);
        filled += piece.byteLength;
      }
      if (filled !== target.byteLength) throw new SourceCut(`${filled} of ${target.byteLength} bytes at ${offset}`);
    },
  };
}

interface Window {
  start: number;
  bytes: Uint8Array;
}

/**
 * A source over windows that another thread reads (check-pool/worker.ts): it asks for `windowBytes` at a time and keeps
 * the last two, so the many small reads of a check in file order cost few requests.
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
    async readInto(offset, target) {
      checkRange(size, offset, target.byteLength);
      let filled = 0;
      while (filled < target.byteLength) {
        const window = await windowAt(offset + filled);
        const from = offset + filled - window.start;
        const piece = window.bytes.subarray(from, from + target.byteLength - filled);
        target.set(piece, filled);
        filled += piece.byteLength;
      }
    },
  };
}
