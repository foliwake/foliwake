// Ports of a new instance: taken = published by another Foliwake instance (labels → ports) or not
// bindable on the chosen interface now (a test listen). The default is the first free port from
// 8080 (the Jaeger UI from 16686, always 127.0.0.1). A port typed by hand is never swapped for
// another silently: the public address must match it.
import net from 'node:net';

import type { DockerContext } from './context.js';
import type { Instance } from './instance.js';

export const DEFAULT_PORT = 8080;
export const DEFAULT_JAEGER_PORT = 16686;
const SEARCH = 100;

/** True when `port` can be bound on `host` now. */
export function canListen(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen({ host, port, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

/** Ports published by the instances on this engine, with the instance that holds each. */
export function portsInUse(instances: readonly Instance[]): Map<number, string> {
  const used = new Map<number, string>();
  for (const instance of instances) {
    for (const container of instance.containers) for (const published of container.ports) used.set(published.port, instance.name);
  }
  return used;
}

/** Why `port` cannot be used on `host`, or null: another instance publishes it, or something listens on it. */
export async function portProblem(ctx: DockerContext, used: Map<number, string>, host: string, port: number): Promise<string | null> {
  const holder = used.get(port);
  if (holder) return `${port} is used by instance ${holder}`;
  const free = await (ctx.portFree ?? canListen)(host, port);
  return free ? null : `${port} is used by another program`;
}

/** The first usable port from `start` on `host`, or null when none of the next SEARCH is. */
export async function firstFreePort(ctx: DockerContext, used: Map<number, string>, host: string, start: number): Promise<number | null> {
  for (let port = start; port < start + SEARCH && port <= 65535; port++) {
    if ((await portProblem(ctx, used, host, port)) === null) return port;
  }
  return null;
}

/** A port number from text (1–65535), or null. */
export function parsePort(text: string): number | null {
  if (!/^\d{1,5}$/.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : null;
}
