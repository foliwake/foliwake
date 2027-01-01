import { createServer } from 'node:http';
import { Readable } from 'node:stream';

import { createLiveCollectionLookup, type SiteCollectionStore } from './release-delivery.js';

/** Explicit local origin for a trusted application or a reverse proxy. */
export async function startCollectionLookup(options: SiteCollectionStore, port: number) {
  const lookup = createLiveCollectionLookup(options);
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (incoming, outgoing) => {
    const controller = new AbortController();
    outgoing.once('close', () => controller.abort());
    const handle = async () => {
      const method = incoming.method ?? 'GET';
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (value !== undefined) headers.set(name, typeof value === 'string' ? value : value.join(', '));
      }
      const body =
        method === 'POST'
          ? {
              body: Readable.toWeb(incoming) as ReadableStream<Uint8Array>,
              duplex: 'half' as const,
            }
          : {};
      const response = await lookup(
        new Request(new URL(incoming.url ?? '/', 'http://127.0.0.1'), {
          method,
          headers,
          signal: controller.signal,
          ...body,
        }),
      );
      const bytes = Buffer.from(await response.arrayBuffer());
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(bytes);
    };
    void handle().catch(() => {
      if (!outgoing.headersSent) outgoing.writeHead(400, { 'Cache-Control': 'private, no-store' });
      outgoing.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    const listening = () => {
      server.off('error', reject);
      resolve();
    };
    server.once('error', reject);
    server.listen(port, '127.0.0.1', listening);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Collection lookup did not bind a TCP listener.');
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
