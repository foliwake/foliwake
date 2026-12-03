// Where the dev server listens (src/server/server.ts): 127.0.0.1, or FOLIWAKE_DEV_LISTEN_HOST.
import net from 'node:net';

import { envName, setting } from '@foliwake/release-formats/brand';

export const DEFAULT_HOST = '127.0.0.1';

/**
 * The address the dev server listens on: 127.0.0.1, or FOLIWAKE_DEV_LISTEN_HOST (an IP address). `foliwake dev`
 * of @foliwake/cli without the engine on the computer runs this server in a container of the image and sets it to
 * 0.0.0.0 there, publishing the port on the host's 127.0.0.1 only. Pages still answer loopback names only.
 */
export function devListenHost(env: NodeJS.ProcessEnv = process.env): string {
  const host = setting('DEV_LISTEN_HOST', env);
  if (!host) return DEFAULT_HOST;
  if (net.isIP(host)) return host;
  throw new Error(`${envName('DEV_LISTEN_HOST')} must be an IP address such as 0.0.0.0; got ${JSON.stringify(host)}.`);
}

/** Starts `server` listening on `host`:`port`; rejects with the listen error (EADDRINUSE …). */
export function listenOn(server: net.Server, port: number, host: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}
