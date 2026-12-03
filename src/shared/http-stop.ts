// Stopping an HTTP server without cutting off the requests it is answering: it takes no new
// connection and closes its idle ones at once; the connections still answering a request stay
// until the caller has waited for those requests, then end() closes what is left.
import type { Server } from 'node:http';

export interface Listener {
  /** Closes the remaining (idle keep-alive) connections; resolves when the server has closed. */
  end(): Promise<void>;
}

/** Stops `server` accepting connections and closes its idle ones. */
export function stopAccepting(server: Server): Listener {
  const closed = new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  server.closeIdleConnections();
  return {
    end() {
      server.closeAllConnections();
      return closed;
    },
  };
}
