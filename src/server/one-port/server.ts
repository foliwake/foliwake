// `foliwake server`: the dashboard, the API (core, sign-in, CLI login), live and preview on ONE
// port. The parts keep their own request handlers and checks (Host, session, CSRF, preview
// credential); this listener only chooses the part (routes.ts) and hands the request over in
// process (dispatch.ts); live and preview follow the server's site store (new sites are served without a
// restart). The author's view of a document is served on the preview host (author-view.ts).
// With a connections file in the data folder, the Drupal editor integration answers the review host
// (./integration.ts).
// Website history (*.<history domain>) is the admin's history listener (src/admin/history-start.ts),
// with the same rules as `foliwake admin --history-port`: signed-in admins only, by a single-use grant.
// The dashboard, the API and the history also listen on a loopback port of their own, which nothing
// outside the process uses. Varnish or Caddy may still sit in front (FOLIWAKE_TRUST_PROXY=1).
import { type Server, createServer } from 'node:http';

import type { HistoryListenerOptions } from '../../admin/history-start.js';
import { type AdminServer, startAdminServer } from '../../admin/server.js';
import { type ServerAuth, openServerAuth } from '../../auth/server-auth.js';
import { stopAccepting } from '../../shared/http-stop.js';
import { limitRequestTimes } from '../../shared/request-times.js';
import type { CoreRuntime } from '../../core/index.js';
import { startEngineUpdates } from '../../engine-updates/index.js';
import { newFilesLimits } from '../../http/files-limits.js';
import { openLargeChecks } from '../../http/open-large-checks.js';
import { startApiServer } from '../../http/server.js';
import { closeLocalStores } from '../../store/index.js';
import { registerRedirectListener, startingRedirectListener } from '../../sites/redirect-delivery.js';
import { startOriginSet } from './origins.js';
import { createPreviewGate } from './preview-gate.js';
import { type ServerIntegration, startServerIntegration } from './integration.js';
import { createAuthorView } from './author-view.js';
import { createDispatch } from './dispatch.js';
import type { RouteTable } from './routes.js';
import { vclTargetOf, writeServerVcl } from './varnish-vcl.js';
import type { ProjectConfig } from '../../sites/config.js';
import { type ServerSettings, localStorageEndpoint, publicPortOf } from './settings.js';

export interface OnePortServer {
  server: Server;
  port: number;
  auth: ServerAuth;
  /** The effective history domain (FOLIWAKE_HISTORY_DOMAIN, else `addresses.historyDomain`, else the default). */
  historyDomain: string | null;
  /** The Drupal editor integration (null: no connections file in the data folder). */
  integration: ServerIntegration | null;
  close(): Promise<void>;
}

export interface OnePortOptions {
  settings: ServerSettings;
  configFile: string;
  runtime: CoreRuntime;
  log?: (line: string) => void;
}

/**
 * History on a loopback port of its own; its links name the history domain and the one public port. Locally
 * (http://localhost:<port>) the domain is history.localhost, which browsers resolve to this computer.
 */
function historyOptions(settings: ServerSettings): HistoryListenerOptions {
  const publicPort = publicPortOf(settings.publicOrigin);
  const domain = settings.historyDomainSet ? settings.historyDomain : null;
  return { port: 0, domain, fallbackDomain: settings.historyDomain, scheme: settings.scheme, publicPort };
}

/** What the dashboard gets of the server's settings: its history listener, the data folder and the storage in it. */
function adminSettings(settings: ServerSettings) {
  const { dataDir } = settings;
  return { history: historyOptions(settings), localStorageRoot: localStorageEndpoint(dataDir), dataDir };
}

/**
 * The dashboard's and the API's listeners, each closed by `parts`. Both take files, so one set of limits is behind them:
 * the requests of one account and the memory of this process count once. So do the checks of large files, which end
 * after both listeners.
 */
async function startListeners(
  { settings, configFile, runtime, log }: Required<OnePortOptions>,
  openAuth: () => Promise<ServerAuth>,
  parts: Array<() => Promise<void>>,
) {
  const { publicOrigin, trustProxy } = settings;
  const limits = newFilesLimits();
  const largeChecks = openLargeChecks(runtime);
  parts.push(() => largeChecks.close());
  const common = { openAuth, port: 0, publicOrigin, trustProxy };
  const engineUpdates = startEngineUpdates({ log, dataDir: settings.dataDir });
  parts.push(async () => engineUpdates.stop());
  const admin = await startAdminServer({
    ...common,
    ...adminSettings(settings),
    configFile,
    create: true,
    filesLimits: limits,
    largeChecks,
    engineUpdates,
  });
  parts.push(() => admin.close());
  const api = await startApiServer({ ...common, runtime, files: { limits, largeChecks } });
  parts.push(() => api.close());
  return { admin, api };
}

/** Which host names lead to which part of the server. */
function routeTable(settings: ServerSettings, admin: AdminServer, integration: ServerIntegration | null): RouteTable {
  return {
    adminHost: new URL(settings.publicOrigin).hostname,
    previewDomain: settings.previewDomain,
    ...(admin.history ? { historyDomain: admin.history.domain } : {}),
    ...(integration ? { reviewHost: settings.reviewHost } : {}),
  };
}

/** With a Varnish of its own: its VCL follows the sites, one write at a time; a failure is logged. */
function vclWriter(settings: ServerSettings, log: (line: string) => void): (project: ProjectConfig) => void {
  const target = vclTargetOf(process.env, settings.port);
  if (target === null) return () => {};
  let queue = Promise.resolve();
  return (project) => {
    queue = queue
      .then(() => writeServerVcl(project, target))
      .catch((error: unknown) => log(`server: the Varnish configuration was not written: ${String(error)}`));
  };
}

export async function startOnePortServer({ settings, configFile, runtime, log = (line) => console.log(line) }: OnePortOptions): Promise<OnePortServer> {
  const { publicOrigin, slices, readersFile, readerKeys } = settings;
  // One sign-in state for the dashboard and the API: the same accounts, sessions and cookies.
  const finishStart = startingRedirectListener(configFile);
  const auth = await openServerAuth({ configFile, publicOrigin }).catch((error: unknown) => {
    finishStart();
    throw error;
  });
  const shared = async (): Promise<ServerAuth> => ({ ...auth, close: async () => {} });
  const parts: Array<() => Promise<void>> = [];
  try {
    const { admin, api } = await startListeners({ settings, configFile, runtime, log }, shared, parts);
    const delivery = { slices, readersFile, readerKeys };
    const origins = await startOriginSet({ configFile, log, onProject: vclWriter(settings, log), ...delivery });
    parts.push(async () => origins.close());
    // Last to start, first to close: its worker ends before the parts it publishes through.
    const integration = await startServerIntegration({ settings, configFile, log });
    if (integration) parts.push(() => integration.close());
    const gate = createPreviewGate({ auth: () => auth, publicOrigin, previewDomain: settings.previewDomain, scheme: settings.scheme, previewSite: async (host) => origins.previewSite(host) });
    const table = routeTable(settings, admin, integration);

    const authorView = createAuthorView({
      runtime,
      gate,
      grantOfKey: (key) => api.grantOf(key),
      grantOfAccount: (account) => auth.accounts.grantOf(account),
      previewSite: (host) => origins.previewSite(host),
    });
    const dispatch = createDispatch({ api, admin, gate, origins, integration, authorView }, table);

    const server = createServer((req, res) => {
      dispatch(req, res).catch((error: unknown) => {
        log(`server: ${req.method} ${req.url} failed: ${error instanceof Error ? error.message : String(error)}`);
        if (res.headersSent) return void res.destroy();
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Unexpected server error.\n');
      });
    });
    limitRequestTimes(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(settings.port, settings.listenHost, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (address && typeof address === 'object') {
      server.once('close', registerRedirectListener(configFile, address));
    }
    finishStart();
    return {
      server,
      port: typeof address === 'object' && address ? address.port : settings.port,
      auth,
      historyDomain: admin.history?.domain ?? null,
      integration,
      // No new connections, and no cleaning, which a request may be waiting for;
      // then the parts close, each after its own work (the dashboard's requests,
      // jobs and their traces; the API's core operations); then the remaining connections and the shared
      // resources. `foliwake server` bounds the wait.
      close: async () => {
        const listener = stopAccepting(server);
        const cleaningEnds = admin.stopCleaning();
        for (const close of parts.reverse()) await close();
        await cleaningEnds;
        await listener.end();
        await auth.close();
        closeLocalStores();
      },
    };
  } catch (error) {
    // Release any waiting recovery before shutdown waits for the worker.
    finishStart();
    for (const close of parts.reverse()) await close().catch(() => {});
    await auth.close();
    throw error;
  }
}
