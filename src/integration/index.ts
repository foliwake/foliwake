// Integration service entry: connections → runtimes (engine,
// integration.db, freshness reader) → worker → HTTP listener.
import type { Server } from 'node:http';

import type { Env } from '@foliwake/release-formats/brand';
import type { CredentialedSite, ProjectConfig } from '../sites/config.js';
import { isWorkingFolder } from '../sources/snapshots.js';
import { integrationLog } from '../observability/integration.js';
import { type IntegrationConfig, IntegrationConfigError, connectionSecrets } from './config.js';
import { type SiteEngine, createSiteEngine, integrationDbPath } from './engine.js';
import { type FreshnessReader, createFreshnessReader } from './freshness.js';
import { type ServerRuntime, startIntegrationServer } from './server.js';
import { withShownTexts } from './shown-texts.js';
import { openIntegrationStore } from './store.js';
import { type Worker, type WorkerOptions, createWorker } from './worker.js';

export { loadIntegrationConfig, parseIntegrationConfig, IntegrationConfigError } from './config.js';

export interface StartIntegrationOptions {
  config: IntegrationConfig;
  project: ProjectConfig;
  env?: Env;
  /** Overrides server.port (0: a free port). */
  port?: number;
  host?: string;
  worker?: WorkerOptions;
  /** Tests: wrap or replace the engine of a site. */
  engineFor?: (site: CredentialedSite, connectionId: string) => Promise<SiteEngine>;
  /** Tests: wrap the freshness reader. */
  freshnessFor?: (reader: FreshnessReader, connectionId: string) => FreshnessReader;
  /** Tests: whether a connection is active (default: its configured `active`). */
  activeFor?: (connectionId: string) => boolean;
  log?: (line: string) => void;
}

export interface IntegrationService {
  server: Server;
  worker: Worker;
  runtimes: ReadonlyMap<string, ServerRuntime>;
  origin: string;
  reviewBase: string;
  close(): Promise<void>;
}

/** Where a listening server answers. */
function originOf(server: Server): string {
  const address = server.address();
  if (address === null || typeof address !== 'object') return '';
  const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  return `http://${host}:${address.port}`;
}

export async function startIntegration({
  config,
  project,
  env = process.env,
  port,
  host,
  worker: workerOptions = {},
  engineFor,
  freshnessFor,
  activeFor,
  log = (line) => integrationLog.warn`${line}`,
}: StartIntegrationOptions): Promise<IntegrationService> {
  const { selectSite } = await import('../sites/config.js');
  const runtimes = new Map<string, ServerRuntime>();
  const opened: Array<{ close(): void }> = [];
  try {
    for (const connection of config.connections) {
      if (!project.sites.has(connection.site))
        throw new IntegrationConfigError(
          `connection "${connection.id}": site "${connection.site}" is not in ${project.file}`,
        );
      const site = selectSite(project, connection.site);
      const source = site.sources.find((s) => s.id === connection.sourceId);
      if (!source)
        throw new IntegrationConfigError(
          `connection "${connection.id}": site "${site.id}" has no source "${connection.sourceId}"`,
        );
      if (isWorkingFolder(source))
        throw new IntegrationConfigError(
          `connection "${connection.id}": source "${connection.sourceId}" is a working folder; the editor integration needs a snapshot source (e.g. drupal)`,
        );
      const secrets = connectionSecrets(connection, env);
      const engine = withShownTexts(
        engineFor ? await engineFor(site, connection.id) : await createSiteEngine(site),
        log,
      );
      opened.push(engine);
      const store = openIntegrationStore(integrationDbPath(site));
      opened.push(store);
      const reader = createFreshnessReader(connection.freshness, secrets.freshnessToken);
      runtimes.set(connection.id, {
        config: connection,
        secrets,
        engine,
        store,
        freshness: freshnessFor ? freshnessFor(reader, connection.id) : reader,
        isActive: () => (activeFor ? activeFor(connection.id) : connection.active),
      });
    }
  } catch (error) {
    for (const o of opened.reverse()) o.close();
    throw error;
  }
  const worker = createWorker(runtimes, { log, ...workerOptions });
  const server = startIntegrationServer({ runtimes, worker, reviewBaseUrl: config.server.reviewBaseUrl, log });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port ?? config.server.port, host ?? config.server.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  worker.start();
  return {
    server,
    worker,
    runtimes,
    origin: originOf(server),
    reviewBase: server.reviewBase(),
    async close() {
      worker.stop();
      await worker.idle();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
      for (const o of opened.reverse()) o.close();
    },
  };
}
