// How the dashboard server stops (src/admin/server.ts close()): it takes no new connection, waits
// for the requests it is already answering (a core procedure over /api/rpc until it has finished,
// also when its client has gone; a request may be about to start a job), then for the jobs it
// accepted (queued ones too) and the end of their traces; only then does it close what they use.
// The caller bounds the wait (src/cli/signal-stop.ts).
import type { Server, ServerResponse } from 'node:http';

import { drainJobs } from '../observability/admin.js';
import { stopAccepting } from '../shared/http-stop.js';
import type { Operations } from './operations.js';
import { type CoreRuntime, closeCore } from '../core/index.js';

/** The requests a server is answering, each until its handler has settled and its response has ended. */
export class RequestTracker {
  readonly #pending = new Set<Promise<unknown>>();

  /**
   * Keeps one request until `work` (its handler, which answers its own errors) has settled and `res`
   * has closed: the handler covers work that goes on after a client has gone (the /api/rpc handler
   * settles when its procedure has finished, src/http/rpc.ts), the response a handler that settles
   * before it has answered.
   */
  track(work: Promise<unknown>, res: ServerResponse): void {
    const ended = new Promise<void>((resolve) => {
      res.once('close', () => resolve());
    });
    const done = Promise.allSettled([work, ended]);
    this.#pending.add(done);
    void done.then(() => this.#pending.delete(done));
  }

  /** Resolves when no request is being answered. */
  async settled(): Promise<void> {
    while (this.#pending.size > 0) await Promise.allSettled([...this.#pending]);
  }
}

type Draining = Pick<Operations, 'drain'>;

/** The jobs of the dashboard, and the operations core runs in this process (a preview, a rollback). */
export function allWork(operations: Draining, runtime: CoreRuntime): Draining {
  return {
    drain: async () => {
      await Promise.all([operations.drain(), closeCore(runtime)]);
    },
  };
}

/**
 * Stops the dashboard's work in order: no new requests, the requests in flight, the jobs and their traces.
 * `stopFirst` ends, before anything is waited for, what those may be waiting for themselves (a cleaning).
 */
export async function stopWork(
  server: Server,
  requests: RequestTracker,
  operations: Draining,
  stopFirst: () => Promise<void> = async () => {},
): Promise<void> {
  const ended = stopFirst();
  const listener = stopAccepting(server);
  await requests.settled();
  await listener.end();
  await operations.drain();
  await drainJobs();
  await ended;
}
