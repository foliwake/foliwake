// The completions of one spooled session in this server process, one after the other. Each would check the file and
// write it to the store, on a local folder a whole copy on the disk that was reserved for one. When its turn comes, the
// next one finds the parts gone and the file stored, or goes on with the parts if the one before failed. The parts of a
// session are on one process only, so no other process writes it meanwhile.
import { type InTurn, turns } from '../../shared/turns.js';

/** By session folder: its turns, and how many completions have or await one. */
const sessions = new Map<string, { inTurn: InTurn; users: number }>();

const NEVER = new AbortController().signal;

/** Runs `complete` when no other completion of the session runs; `signal`: its client left, waiting or not. */
export async function inCompletionTurn<T>(
  dir: string,
  signal: AbortSignal = NEVER,
  complete: () => Promise<T>,
): Promise<T> {
  const session = sessions.get(dir) ?? { inTurn: turns(1), users: 0 };
  sessions.set(dir, session);
  session.users += 1;
  try {
    return await session.inTurn(signal, complete);
  } finally {
    session.users -= 1;
    if (session.users === 0) sessions.delete(dir);
  }
}
