// Integration service entry: connections → runtimes (engine,
// integration.db, freshness reader) → worker → HTTP listener.
import type { Server } from 'node:http';

import type { Env } from '@foliwake/release-formats/brand';
import type { CredentialedSite, ProjectConfig } from '../sites/config.js';
import { isWorkingFolder } from '../sources/snapshots.js';
import { integrationLog } from '../observability/integration.js';
import { type ConnectionConfig, type IntegrationConfig, IntegrationConfigError, connectionSecrets } from './config.js';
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

type Opened = Array<{ close(): void }>;
type RuntimeOptions = Pick<StartIntegrationOptions, 'project' | 'engineFor' | 'freshnessFor' | 'activeFor'> & {
  env: Env;
  log: (line: string) => void;
};

/** The site of a connection, which must have the source it names, and a snapshot of it to work on. */
async function siteOf(connection: ConnectionConfig, project: ProjectConfig): Promise<CredentialedSite> {
  const { selectSite } = await import('../sites/config.js');
  const refuse = (problem: string): never => {
    throw new IntegrationConfigError(`connection "${connection.id}": ${problem}`);
  };
  if (!project.sites.has(connection.site)) refuse(`site "${connection.site}" is not in ${project.file}`);
  const site = selectSite(project, connection.site);
  const source = site.sources.find((one) => one.id === connection.sourceId);
  if (!source) return refuse(`site "${site.id}" has no source "${connection.sourceId}"`);
  if (isWorkingFolder(source)) {
    refuse(
      `source "${connection.sourceId}" is a working folder; the editor integration needs a snapshot source ` +
        '(e.g. drupal)',
    );
  }
  return site;
}

/** What one connection works with. What it opens goes to `opened` at once, also when a later step fails. */
async function openRuntime(
  connection: ConnectionConfig,
  opened: Opened,
  { project, env, log, engineFor, freshnessFor, activeFor }: RuntimeOptions,
): Promise<ServerRuntime> {
  const site = await siteOf(connection, project);
  const secrets = connectionSecrets(connection, env);
  const engine = withShownTexts(engineFor ? await engineFor(site, connection.id) : await createSiteEngine(site), log);
  opened.push(engine);
  const store = openIntegrationStore(integrationDbPath(site));
  opened.push(store);
  const reader = createFreshnessReader(connection.freshness, secrets.freshnessToken);
  return {
    config: connection,
    secrets,
    engine,
    store,
    freshness: freshnessFor ? freshnessFor(reader, connection.id) : reader,
    isActive: () => (activeFor ? activeFor(connection.id) : connection.active),
  };
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

function closeAll(opened: Opened): void {
  for (const one of opened.reverse()) one.close();
}

export async function startIntegration(options: StartIntegrationOptions): Promise<IntegrationService> {
  const { config, env = process.env, port, host, worker: workerOptions = {} } = options;
  const { log = (line: string) => integrationLog.warn`${line}` } = options;
  const runtimes = new Map<string, ServerRuntime>();
  const opened: Opened = [];
  try {
    for (const connection of config.connections) {
      runtimes.set(connection.id, await openRuntime(connection, opened, { ...options, env, log }));
    }
  } catch (error) {
    closeAll(opened);
    throw error;
  }
  const worker = createWorker(runtimes, { log, ...workerOptions });
  const server = startIntegrationServer({ runtimes, worker, reviewBaseUrl: config.server.reviewBaseUrl, log });
  await listen(server, port ?? config.server.port, host ?? config.server.host);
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
      closeAll(opened);
    },
  };
}
