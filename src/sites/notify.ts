// How the services on one machine learn right away that the sites or the
// server file changed:
// a service that follows the store binds a UDP socket on 127.0.0.1 and records
// its port in the store; whoever writes sends each recorded port one datagram
// after the commit. A datagram carries no data and is trusted for nothing: it
// only makes the service compare the store revision and the file's sha-256 now
// instead of at its next safety check (about once a minute). Registrations are
// refreshed at every safety check and dropped when stale, so a process that died
// without unregistering is forgotten. Postgres can use LISTEN/NOTIFY instead.
import dgram from 'node:dgram';

import type { SiteStore } from './store/types.js';

const LOOPBACK = '127.0.0.1';
/** A nudge carries nothing; a receiver reads nothing from what arrives. */
const EMPTY = Buffer.alloc(0);
/** A registration not refreshed for this long is dropped (several missed safety checks). */
export const LISTENER_STALE_MS = 5 * 60_000;

/** Sends every registered local service a nudge; never fails the write that called it. */
export async function notifySiteChange(store: SiteStore, now: () => number = Date.now): Promise<void> {
  let listeners: Array<{ port: number }>;
  try {
    listeners = await store.listeners(now() - LISTENER_STALE_MS);
  } catch {
    return; // the change is committed; services find it at their safety check
  }
  if (listeners.length === 0) return;
  const socket = dgram.createSocket('udp4');
  try {
    await Promise.all(listeners.map(({ port }) => new Promise<void>((resolve) => socket.send(EMPTY, port, LOOPBACK, () => resolve()))));
  } finally {
    socket.close();
  }
}

export interface ChangeListener {
  /** Refreshes the registration (call at every safety check). */
  refresh(): Promise<void>;
  close(): Promise<void>;
}

/** Takes nudges for this process: `onNudge` runs for each datagram. */
export async function listenForSiteChanges(store: SiteStore, onNudge: () => void): Promise<ChangeListener> {
  const socket = dgram.createSocket('udp4');
  socket.on('message', () => onNudge()); // the payload is never read
  socket.on('error', () => {}); // a broken socket only loses nudges; the safety check remains
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, LOOPBACK, () => {
      socket.off('error', reject);
      resolve();
    });
  });
  socket.unref();
  const { port } = socket.address();
  await store.listen(port, process.pid);
  return {
    refresh: () => store.listen(port, process.pid),
    async close() {
      await store.unlisten(port).catch(() => {});
      socket.close();
    },
  };
}
