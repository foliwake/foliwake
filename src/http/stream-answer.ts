// A stored file as the body of an HTTP answer, in pieces as the store gives them. Whatever is wrong before its first
// piece is thrown before the answer begins, to be refused with a status; a failure after that is thrown too, to be
// logged, and the answer is cut off. Neither is ever taken for a client that left.
//
// Nobody is waited for without end: a store that gives nothing for the idle time has not answered, from the first
// question on, and a client that takes nothing for as long loses its answer. Either way the work ends at once, also
// when the store never settles what it was asked, so that whoever bounds such answers has the place back.
import type { ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { OriginalUnavailable } from '../catalog/index.js';

export const IDLE_MS = 30_000;

/** How much of a file waits in memory for its client, beside the piece on its way. */
const AHEAD_BYTES = 64 * 1024;

type Pieces = AsyncGenerator<Uint8Array>;

export interface OpenedFile {
  headers: Record<string, string>;
  pieces: Pieces;
}

/** `work`, or the reason of `signal` once it is aborted, whether `work` ever settles or not. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason as Error);
    const settled = () => signal.removeEventListener('abort', stop);
    work.then(resolve, reject).finally(settled);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}

/** The waits for the store of one answer, each at most `idleMs` long; `signal` ends what the store does for it. */
class StoreWaits {
  readonly #silent = new AbortController();
  readonly signal: AbortSignal;
  #isWaiting = false;

  constructor(
    gone: AbortSignal,
    readonly idleMs: number,
  ) {
    this.signal = AbortSignal.any([gone, this.#silent.signal]);
  }

  /** Whether the answer waits for the store now, and not for its client. */
  get isWaiting(): boolean {
    return this.#isWaiting;
  }

  async for<T>(work: Promise<T>): Promise<T> {
    this.#isWaiting = true;
    const timer = setTimeout(() => this.#silent.abort(new OriginalUnavailable('unread')), this.idleMs);
    try {
      return await unlessAborted(work, this.signal);
    } finally {
      clearTimeout(timer);
      this.#isWaiting = false;
    }
  }
}

async function* bodyOf(first: IteratorResult<Uint8Array>, pieces: Pieces, waits: StoreWaits): Pieces {
  try {
    let next = first;
    while (!next.done) {
      yield next.value;
      next = await waits.for(pieces.next());
    }
  } finally {
    // Not waited for: a store that is silent does not let go either.
    pieces.return(undefined).catch(() => {});
  }
}

/** `pieces`, with the failure of its own, if it had one before the client left. */
function watched(pieces: Pieces, gone: AbortSignal) {
  const seen: { failure: Error | null } = { failure: null };
  async function* pass(): Pieces {
    try {
      yield* pieces;
    } catch (error) {
      if (!gone.aborted) seen.failure = error as Error;
      throw error;
    }
  }
  return { pieces: pass(), seen };
}

/** The file with its first piece. */
async function begun(opening: Promise<OpenedFile>) {
  const { headers, pieces } = await opening;
  return { headers, pieces, first: await pieces.next() };
}

/**
 * Sends the file that `open` gives with its headers. `gone`: aborted when the client left (goneSignal). Throws what
 * went wrong, before or after the headers were sent; a client that left while it was served is no failure.
 */
export async function sendInPieces(
  res: ServerResponse,
  open: (signal: AbortSignal) => Promise<OpenedFile>,
  { gone, idleMs = IDLE_MS }: { gone: AbortSignal; idleMs?: number | undefined },
): Promise<void> {
  const waits = new StoreWaits(gone, idleMs);
  const { headers, pieces, first } = await waits.for(begun(open(waits.signal)));
  res.setTimeout(idleMs, () => {
    if (!waits.isWaiting) res.destroy();
  });
  res.writeHead(200, headers);
  const sent = watched(bodyOf(first, pieces, waits), gone);
  const body = Readable.from(sent.pieces, { objectMode: false, highWaterMark: AHEAD_BYTES });
  await pipeline(body, res).catch((error: unknown) => {
    // The connection closes after a failure of the file too, so `gone` alone does not say that the client left.
    if (sent.seen.failure !== null) throw sent.seen.failure;
    if (!gone.aborted) throw error;
  });
}
