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
  /** Stops opening files and answers once every file opened is closed; only then may the parts' pins go. */
  closeAll(): Promise<void>;
}

export function spoolReaders(site: FileSite, session: UploadSessionRecord): SpoolReaders {
  const files = session.parts.map((part) => partPath(site, session.id, part));
  const opened = new Set<ReadStream>();
  let stopped = false;
  async function* pieces() {
    for (const file of files) {
      if (stopped) return;
      const reader = createReadStream(file, { highWaterMark: READ_PIECE_BYTES });
      opened.add(reader);
      yield* reader;
    }
  }
  return {
    stream: () => Readable.toWeb(Readable.from(pieces())) as ReadableStream<Uint8Array>,
    async closeAll() {
      stopped = true;
      await Promise.all([...opened].map(closeFully));
    },
  };
}
