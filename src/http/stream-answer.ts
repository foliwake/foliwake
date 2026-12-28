// A stored file as the body of an HTTP answer, in pieces as the store gives them. Whatever is wrong before its first
// piece is thrown before the answer begins, to be refused with a status; a failure after that is thrown too, to be
// logged, and the answer is cut off. Neither is ever taken for a client that left.
//
// The work waits for one side at a time, the store or the client, and each wait is watched (shared/idle-watch.ts). The
// store has the idle time for its next answer: a size, the opened file, a read that brought something. The client has
// it for each slice it is given, and gets the next one only after it: a slice that nobody takes ends the answer, and
// the store is not read ahead meanwhile.
import type { ServerResponse } from 'node:http';

import { OriginalUnavailable, type Reading } from '../catalog/index.js';
import { ClientGone } from '../shared/gone-signal.js';
import { IdleWatch } from '../shared/idle-watch.js';

export const IDLE_MS = 30_000;

/** What a client is given at once. One that takes less than this in the idle time is too slow to be served. */
const SLICE_BYTES = 64 * 1024;

type Pieces = AsyncGenerator<Uint8Array>;

export interface OpenedFile {
  /** 206 when the pieces are one range of the file. Default: 200. */
  status?: 200 | 206;
  headers: Record<string, string>;
  pieces: Pieces;
}

/** Where a file comes from. */
export interface FileSource {
  /** Asked before the file is opened: how many of its bytes the store will hold in memory; may refuse the file. */
  admit?(): Promise<void>;
  open(reading: Reading): Promise<OpenedFile>;
}

/** Who gets it. Each promise settles once the bytes left for the client; it may never settle. */
export interface FileSink {
  begin(headers: Record<string, string>, status: 200 | 206): void;
  write(slice: Uint8Array): Promise<void>;
  end(): Promise<void>;
}

const silentStore = () => new OriginalUnavailable('unread');
/** A client that takes nothing is as good as gone. */
const idleClient = () => new ClientGone();

/** Lets go of a file that nobody reads any more; its signal is aborted, so the first read ends it. Never waited for. */
function letGo(pieces: Pieces): void {
  pieces
    .next()
    .then(() => pieces.return(undefined))
    .catch(() => {});
}

function* slicesOf(piece: Uint8Array): Generator<Uint8Array> {
  for (let at = 0; at < piece.byteLength; at += SLICE_BYTES) yield piece.subarray(at, at + SLICE_BYTES);
}

/** The file opened; one that is opened after the work was given up is let go. */
async function openWatched(source: FileSource, watch: IdleWatch): Promise<OpenedFile> {
  let opening: Promise<OpenedFile> | undefined;
  try {
    return await watch.during(() => (opening = source.open(watch)), silentStore);
  } catch (error) {
    opening?.then(({ pieces }) => letGo(pieces)).catch(() => {});
    throw error;
  }
}

/** Sends the file of `source` to `sink`. Throws whatever ended it before its end, with the headers sent or not. */
export async function transfer(source: FileSource, sink: FileSink, watch: IdleWatch): Promise<void> {
  if (source.admit) await watch.during(() => source.admit!(), silentStore);
  const { status = 200, headers, pieces } = await openWatched(source, watch);
  const read = () => watch.during(() => pieces.next(), silentStore);
  try {
    let next = await read();
    sink.begin(headers, status);
    while (!next.done) {
      for (const slice of slicesOf(next.value)) await watch.during(() => sink.write(slice), idleClient);
      next = await read();
    }
    await watch.during(() => sink.end(), idleClient);
  } finally {
    letGo(pieces);
  }
}

/** The answer as a sink. A write that fails means that the connection is gone: the file has no part in it. */
function sinkOf(res: ServerResponse): FileSink {
  const settling = (begin: (done: (error?: Error | null) => void) => void) =>
    new Promise<void>((resolve, reject) => {
      begin((error) => (error ? reject(new ClientGone()) : resolve()));
    });
  return {
    begin: (headers, status) => void res.writeHead(status, headers),
    write: (slice) => settling((done) => res.write(slice, done)),
    end: () => settling((done) => res.end(done)),
  };
}

/**
 * Answers with the file of `source`. `gone`: aborted when the client left (goneSignal). Throws what went wrong, before
 * or after the headers were sent; a client that left or stalled while it was served is no failure.
 */
export async function sendInPieces(
  res: ServerResponse,
  source: FileSource,
  { gone, idleMs = IDLE_MS }: { gone: AbortSignal; idleMs?: number | undefined },
): Promise<void> {
  try {
    await transfer(source, sinkOf(res), new IdleWatch(gone, idleMs));
  } catch (error) {
    if (!res.headersSent || !(error instanceof ClientGone)) throw error;
    res.destroy();
  }
}
