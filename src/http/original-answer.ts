// The file of a version of an item as an HTTP answer, for a sign-in key and for a session alike: whole or one range of
// it (original-parts.ts), sent as it comes from the storage, to be saved and never shown. Of a range only that range
// is read (docs/contracts/media-catalog.md §8). Pictures are on their way a few at a time in a server process, the
// others wait: a page may ask for hundreds at once. A file of another kind may take an hour, so it has no part in
// those turns and a bound of its own, over which it is refused (download-bound.ts). A client that goes away, waiting
// or served, ends the work, the read from the storage included.
import type { ServerResponse } from 'node:http';

import type { Reading } from '../catalog/index.js';
import type { OriginalFile } from '../core/media/original.js';
import { goneSignal } from '../shared/gone-signal.js';
import { type InTurn, turns } from '../shared/turns.js';
import { type DownloadBound, downloads } from './download-bound.js';
import { type OriginalAsking, originalAnswerOf } from './original-parts.js';
import type { PlayerElement } from './player-request.js';
import { sendInPieces } from './stream-answer.js';

/** Pictures on their way at once. */
export const ORIGINALS_AT_ONCE = 4;

const inTurn = turns(ORIGINALS_AT_ONCE);

const WHOLE: OriginalAsking = { method: 'GET', headers: {} };

/** What the answers of a process share, and how long one waits for a silent store or client. */
export interface OriginalSending {
  /** The request, for its range. Default: one for the whole file. */
  asking?: OriginalAsking;
  /** Whether it is for a player of the dashboard: only a recording or a video, in a place that players may have. */
  isPlayer?: boolean;
  /** The element that plays, which gets its own kind of file only; null when the dashboard asks in its place. */
  element?: PlayerElement | null;
  pictures?: InTurn;
  others?: Pick<DownloadBound, 'run'>;
  idleMs?: number;
}

/** Sends the file that `find` answers with; whatever is wrong before its first byte is thrown, to be refused. */
export async function sendOriginal(
  res: ServerResponse,
  find: () => Promise<OriginalFile>,
  sending: OriginalSending = {},
): Promise<void> {
  const { asking = WHOLE, isPlayer = false, element = null, pictures = inTurn, others = downloads, idleMs } = sending;
  const gone = goneSignal(res);
  const file = await find();
  const { status, headers, span } = originalAnswerOf(file, asking, isPlayer ? (element ?? 'any') : null);
  if (status === 416) return void res.writeHead(status, headers).end();
  const open = async (reading: Reading) => ({ status, headers, pieces: await file.open(reading, span) });
  const send = (admit?: () => Promise<void>) =>
    sendInPieces(res, { open, ...(admit ? { admit } : {}) }, { gone, idleMs });
  if (file.isPicture) return pictures(gone, () => send());
  return others.run((hold) => send(async () => hold(await file.held())), isPlayer);
}
