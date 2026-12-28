// The file of a version of an item as an HTTP answer, for a sign-in key and for a session alike: sent as it comes from
// the storage, to be saved and never shown, by the one policy of files that are only downloaded
// (docs/contracts/media-catalog.md §8.1). Pictures are on their way a few at a time in a server process, the others
// wait: a page may ask for hundreds at once. A file of another kind may take an hour, so it has no part in those turns
// and a bound of its own, over which it is refused (download-bound.ts).
// A client that goes away, waiting or served, ends the work, the read from the storage included.
import type { ServerResponse } from 'node:http';

import { downloadOnlyHeaders } from '@foliwake/release-formats/download-only';

import type { Reading } from '../catalog/index.js';
import type { OriginalFile } from '../core/media/original.js';
import { goneSignal } from '../shared/gone-signal.js';
import { type InTurn, turns } from '../shared/turns.js';
import { type DownloadBound, downloads } from './download-bound.js';
import { sendInPieces } from './stream-answer.js';
import { SECURITY_HEADERS } from './wire.js';

/** Pictures on their way at once. */
export const ORIGINALS_AT_ONCE = 4;

const inTurn = turns(ORIGINALS_AT_ONCE);

/** What the answers of a process share, and how long one waits for a silent store or client. */
export interface OriginalSending {
  pictures?: InTurn;
  others?: Pick<DownloadBound, 'run'>;
  idleMs?: number;
}

/** Sends the file that `find` answers with; whatever is wrong before its first byte is thrown, to be refused. */
export async function sendOriginal(
  res: ServerResponse,
  find: () => Promise<OriginalFile>,
  { pictures = inTurn, others = downloads, idleMs }: OriginalSending = {},
): Promise<void> {
  const gone = goneSignal(res);
  const file = await find();
  const headers = downloadOnlyHeaders({ ...SECURITY_HEADERS, 'content-length': String(file.bytes) }, file.name);
  const open = async (reading: Reading) => ({ headers, pieces: await file.open(reading) });
  const send = (admit?: () => Promise<void>) =>
    sendInPieces(res, { open, ...(admit ? { admit } : {}) }, { gone, idleMs });
  if (file.isPicture) return pictures(gone, () => send());
  return others.run((hold) => send(async () => hold(await file.held())));
}
