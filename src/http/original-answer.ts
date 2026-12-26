// The original of a picture as an HTTP answer, for a sign-in key and for a session alike. The whole file is in memory
// from its read until the client has it, so only a few are on their way at once in a server process; the others wait.
// A client that goes away, waiting or served, ends the work, the read from the storage included.
import type { ServerResponse } from 'node:http';
import { finished } from 'node:stream/promises';

import type { OriginalFile } from '../core/media/original.js';
import { goneSignal } from '../shared/gone-signal.js';
import { type InTurn, turns } from '../shared/turns.js';

/** Originals in memory at once. */
export const ORIGINALS_AT_ONCE = 4;

/** A client that takes no byte for so long loses its turn. */
const IDLE_MS = 30_000;

const inTurn = turns(ORIGINALS_AT_ONCE);

export interface OriginalAnswer {
  read: (signal: AbortSignal) => Promise<OriginalFile>;
  headersOf: (file: OriginalFile) => Record<string, string>;
}

export function sendOriginal(res: ServerResponse, answer: OriginalAnswer, among: InTurn = inTurn): Promise<void> {
  const signal = goneSignal(res);
  return among(signal, async () => {
    const file = await answer.read(signal);
    signal.throwIfAborted();
    res.setTimeout(IDLE_MS, () => res.destroy());
    res.writeHead(200, { ...answer.headersOf(file), 'content-length': String(file.bytes.byteLength) });
    res.end(file.bytes);
    // Cut off half way is no failure to answer for: nobody is there any more.
    await finished(res).catch(() => {});
  });
}
