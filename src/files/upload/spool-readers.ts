// A completion's readers of its spooled parts (spool.ts): every file they open is tracked until its descriptor is
// closed, so the completion releases its pins only then (the budget invariant at the top of spool.ts).
import { type ReadStream, createReadStream } from 'node:fs';
import { Readable } from 'node:stream';

import { closeFully } from './close-fully.js';
import type { FileSite } from './context.js';
import type { UploadSessionRecord } from './sessions.js';
import { partPath } from './spool-files.js';

const READ_PIECE_BYTES = 1024 * 1024;

/** A completion's readers of the spooled parts: streams of them, and every file they opened closed at the end. */
export interface SpoolReaders {
  /** The spooled parts in order, as one stream read in pieces; as often as asked (a store write tried again). */
  stream(): ReadableStream<Uint8Array>;
  /** `length` bytes at `offset` of the whole file, which may cross parts; fewer when the parts hold fewer. */
  read(offset: number, length: number): Promise<Buffer>;
  /** Stops opening files and answers once every file opened is closed; only then may the parts' pins go. */
  closeAll(): Promise<void>;
}

/** The bytes of one part that a read of the whole file covers: `start` and `end` (inclusive) inside the part. */
interface PartSlice {
  file: string;
  start: number;
  end: number;
}

// The parts' slices that hold `length` bytes at `offset` of the file, in order.
function slicesOf(parts: readonly { file: string; bytes: number }[], offset: number, length: number): PartSlice[] {
  const slices: PartSlice[] = [];
  let partStart = 0;
  for (const { file, bytes } of parts) {
    const start = Math.max(offset - partStart, 0);
    const end = Math.min(offset + length - partStart, bytes) - 1;
    if (start <= end) slices.push({ file, start, end });
    partStart += bytes;
  }
  return slices;
}

export function spoolReaders(site: FileSite, session: UploadSessionRecord): SpoolReaders {
  const parts = session.parts.map((part) => ({ file: partPath(site, session.id, part), bytes: part.bytes }));
  const opened = new Set<ReadStream>();
  let stopped = false;
  const openPart = (file: string, slice: { start?: number; end?: number } = {}) => {
    const reader = createReadStream(file, { highWaterMark: READ_PIECE_BYTES, ...slice });
    opened.add(reader);
    return reader;
  };
  async function* pieces() {
    for (const { file } of parts) {
      if (stopped) return;
      yield* openPart(file);
    }
  }
  return {
    stream: () => Readable.toWeb(Readable.from(pieces())) as ReadableStream<Uint8Array>,
    async read(offset, length) {
      const read: Buffer[] = [];
      for (const { file, start, end } of slicesOf(parts, offset, length)) {
        if (stopped) break;
        for await (const piece of openPart(file, { start, end })) read.push(piece as Buffer);
      }
      return Buffer.concat(read);
    },
    async closeAll() {
      stopped = true;
      await Promise.all([...opened].map(closeFully));
    },
  };
}
