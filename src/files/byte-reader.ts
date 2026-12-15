// What a format's check reads: a ByteReader over the bytes the caller loaded. A `whole` format gets every byte; a
// `head` format only its first `headBytes`, so a large file is checked without reading it; a `stream` format its
// first `headBytes` too, and then the whole file in pieces (byte-source.ts, check-format.ts); a `none` format
// nothing. The check itself is pure: the caller does the I/O, once, and only as much as the format needs.
import type { FileHandle } from 'node:fs/promises';

/** The bytes of one file that its check may read: `size` is the whole file's, `read` stays inside what was loaded. */
export interface ByteReader {
  readonly size: number;
  read(offset: number, length: number): Uint8Array;
}

/**
 * How a format's bytes are checked: the whole file in memory, its first bytes only, its first bytes and then the
 * whole file in pieces, or not at all.
 */
export type ValidationMode = 'whole' | 'head' | 'stream' | 'none';

/** What a check needs of a format. */
export interface CheckedFormat {
  readonly validate: ValidationMode;
  /** For `head` and `stream`: how many leading bytes the check reads. */
  readonly headBytes?: number;
}

const isCount = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

/** A reader over bytes held in memory: `loaded` are the first bytes of a file of `size` bytes. */
export function bytesReader(loaded: Uint8Array, size: number = loaded.length): ByteReader {
  if (!isCount(size) || loaded.length > size) throw new RangeError(`${loaded.length} bytes loaded of ${size}`);
  return {
    size,
    read(offset, length) {
      if (!isCount(offset) || !isCount(length)) throw new RangeError(`a check read ${length} bytes at ${offset}`);
      // A read past the end of the file is cut at the end; a read past what was loaded is a programming error.
      const end = Math.min(offset + length, size);
      if (end > loaded.length) throw new RangeError(`a check read byte ${end} of ${loaded.length} loaded`);
      return loaded.subarray(Math.min(offset, end), end);
    },
  };
}

/** Whether a format is accepted only after a check of the whole file, so its bytes are complete before it is stored. */
export function isCheckedWhole(format: CheckedFormat): boolean {
  return format.validate === 'whole' || format.validate === 'stream';
}

/** How many leading bytes of a file of `size` bytes a check of this format holds in memory at once. */
export function bytesToCheck(format: CheckedFormat, size: number): number {
  if (format.validate === 'whole') return size;
  if (format.validate === 'head' || format.validate === 'stream') return Math.min(format.headBytes ?? 0, size);
  return 0;
}

async function readLeading(handle: FileHandle, length: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(bytes, filled, length - filled, filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return bytes.subarray(0, filled);
}

// The open file's size now; a file another process writes to while it is checked is refused.
const sizeOf = async (handle: FileHandle): Promise<number> => (await handle.stat()).size;

/**
 * A reader over what a check of `format` needs of an open file of `size` bytes (its size when it was found); null
 * when the file is not that size before and after the read, so a file that grows or shrinks meanwhile is refused.
 */
export async function readerOfHandle(handle: FileHandle, size: number, format: CheckedFormat) {
  if ((await sizeOf(handle)) !== size) return null;
  const needed = bytesToCheck(format, size);
  const loaded = await readLeading(handle, needed);
  if (loaded.length !== needed || (await sizeOf(handle)) !== size) return null;
  return bytesReader(loaded, size);
}
