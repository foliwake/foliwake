// The completions of one spooled session in this server process, one after the other. Each would check the file and
// write it to the store, on a local folder a whole copy on the disk that was reserved for one. When its turn comes, the
// next one finds the parts gone and the file stored, or goes on with the parts if the one before failed. The parts of a
// session are on one process only, so no other process writes it meanwhile.
import { uploadsBusy } from './problems.js';
import { TurnQueue } from './turn-queue.js';

/** How many completions of one session may run or wait. A client asks again only when it had no answer. */
const COMPLETIONS_AT_ONCE = 32;

/** By session folder. */
export const completionTurns = new TurnQueue(COMPLETIONS_AT_ONCE, () =>
  uploadsBusy('This upload is being completed; ask again shortly.'),
);
