// The Drupal editor integration inside `foliwake server` (website/guide/drupal-integration.md): when the
// data folder holds a connections file, the integration service (src/integration/) starts with the server
// and answers the review host on the one port: Drupal's API (/integration/v1/…), the review pages
// (/review/…) and their media. Without the file nothing starts.
//
// The file is read at start: a changed file or a new connected site needs a restart, as with
// `integration serve`.
// Secrets stay in the environment; the file names their variables only.
import { existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';

import { type IntegrationService, loadIntegrationConfig, startIntegration } from '../../integration/index.js';
import { CONNECTIONS_FILE } from '../../integration/config.js';
import { loadProjectConfig } from '../../sites/config.js';
import type { ServerSettings } from './settings.js';

export { CONNECTIONS_FILE };

export interface ServerIntegration {
  /** The connection IDs it serves. */
  connections: string[];
  /** Where review links point (the connections file's `reviewBaseUrl`, else the review host). */
  reviewBase: string;
  handle(req: IncomingMessage, res: ServerResponse): void;
  close(): Promise<void>;
}

/** `<scheme>://<review host>[:<port>]`: the review host on the public origin's port. */
export function reviewOriginOf(settings: Pick<ServerSettings, 'scheme' | 'reviewHost' | 'publicOrigin'>): string {
  const port = new URL(settings.publicOrigin).port;
  return `${settings.scheme}://${settings.reviewHost}${port ? `:${port}` : ''}`;
}

/** The integration of the data folder's connections file; null when there is no such file. */
export async function startServerIntegration(input: {
  settings: ServerSettings;
  configFile: string;
  log: (line: string) => void;
}): Promise<ServerIntegration | null> {
  const file = path.join(input.settings.dataDir, CONNECTIONS_FILE);
  if (!existsSync(file)) return null;
  const config = await loadIntegrationConfig(file);
  const reviewBaseUrl = config.server.reviewBaseUrl ?? reviewOriginOf(input.settings);
  const project = await loadProjectConfig({ file: input.configFile });
  // A loopback listener of its own, unused from outside; the one port hands it the review host.
  const service: IntegrationService = await startIntegration({
    config: { ...config, server: { ...config.server, reviewBaseUrl } },
    project,
    port: 0,
    host: '127.0.0.1',
    log: input.log,
  });
  return {
    connections: [...service.runtimes.keys()],
    reviewBase: service.reviewBase,
    handle: (req, res) => void service.server.emit('request', req, res),
    close: () => service.close(),
  };
}
