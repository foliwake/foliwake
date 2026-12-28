// The file of a version of an item as an HTTP answer, for a sign-in key and for a session alike: sent as it comes from
// the storage, to be saved and never shown, by the one policy of files that are only downloaded
// (docs/contracts/media-catalog.md §8.1). Pictures are on their way a few at a time in a server process, the others
// wait: a page may ask for hundreds at once. A file of another kind may take an hour, so it has no part in those turns.
// A client that goes away, waiting or served, ends the work, the read from the storage included.
import type { ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { downloadOnlyHeaders } from '@foliwake/release-formats/download-only';

import { OriginalUnavailable } from '../catalog/index.js';
import { type OriginalFile, originalRefusal } from '../core/media/original.js';
import { goneSignal } from '../shared/gone-signal.js';
import { type InTurn, turns } from '../shared/turns.js';
import { SECURITY_HEADERS } from './wire.js';

/** Pictures on their way at once. */
export const ORIGINALS_AT_ONCE = 4;

/** A client that takes no byte for so long loses its answer. */
const IDLE_MS = 30_000;

/** How much of a file waits in memory for its client, beside the piece on its way. */
const AHEAD_BYTES = 64 * 1024;

const inTurn = turns(ORIGINALS_AT_ONCE);

type Pieces = AsyncGenerator<Uint8Array>;

/** The first piece, had before the answer begins: until then a file that is damaged can still be refused. */
async function firstOf(pieces: Pieces) {
  try {
    return await pieces.next();
  } catch (error) {
    throw error instanceof OriginalUnavailable ? originalRefusal(error) : error;
  }
}

async function* restOf(first: IteratorResult<Uint8Array>, pieces: Pieces): Pieces {
  if (first.done) return;
  yield first.value;
  yield* pieces;
}

async function send(res: ServerResponse, file: OriginalFile, signal: AbortSignal): Promise<void> {
  const pieces = await file.open(signal);
  const first = await firstOf(pieces);
  signal.throwIfAborted();
  res.setTimeout(IDLE_MS, () => res.destroy());
  res.writeHead(200, downloadOnlyHeaders({ ...SECURITY_HEADERS, 'content-length': String(file.bytes) }, file.name));
  const body = Readable.from(restOf(first, pieces), { objectMode: false, highWaterMark: AHEAD_BYTES });
  await pipeline(body, res).catch((error: unknown) => {
    // A client that left half way is no failure to answer for; a damaged file is one, though its answer has begun.
    if (error instanceof OriginalUnavailable || !signal.aborted) throw error;
  });
}

/** Sends the file that `find` answers with; whatever is wrong before its first byte is thrown, to be refused. */
export async function sendOriginal(
  res: ServerResponse,
  find: () => Promise<OriginalFile>,
  among: InTurn = inTurn,
): Promise<void> {
  const signal = goneSignal(res);
  const file = await find();
  const work = () => send(res, file, signal);
  return file.isPicture ? among(signal, work) : work();
}
