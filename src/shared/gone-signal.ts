// A signal for work that only the client of one request waits for.
import type { ServerResponse } from 'node:http';

/** The client went away before its answer was sent: nobody waits for the work. */
export class ClientGone extends Error {
  constructor() {
    super('the client went away before the answer');
  }
}

/** Aborted (ClientGone) when the connection of `res` ends before the answer was sent whole. */
export function goneSignal(res: ServerResponse): AbortSignal {
  const controller = new AbortController();
  const stop = (): void => {
    if (!res.writableFinished) controller.abort(new ClientGone());
  };
  if (res.destroyed) stop();
  else res.once('close', stop);
  return controller.signal;
}
