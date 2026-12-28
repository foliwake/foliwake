// How long a listener that takes files waits for one request. The largest common request is a part of a file, 16 MiB:
// at 1 Mbit/s it takes 134 seconds, and the bound is about twice that. It holds for every request of the listener, as
// Node has no other; one that sends nothing keeps a connection and no memory.
import type { Server } from 'node:http';

const HEADERS_MS = 20_000;

/** The time for a whole request, its body included. */
export const REQUEST_MS = 300_000;

export function limitRequestTimes(server: Server): void {
  server.headersTimeout = HEADERS_MS;
  server.requestTimeout = REQUEST_MS;
}
