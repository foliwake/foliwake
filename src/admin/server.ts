// `foliwake admin`: one
// listener on 127.0.0.1 serving the built dashboard (dist/admin-ui, only the
// files named in its Vite manifest) and the JSON management API under /api.
//
// Order of checks for every request: Host (421) → route → session (401) →
// CSRF header + same Origin for non-GET (403). Every response carries
// no-store, nosniff, same-origin referrer (no-referrer makes forms post `Origin: null`), DENY, CSP; no CORS.
// The configuration file is fixed for the process lifetime.
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Env } from '@foliwake/release-formats/brand';
import { hostAllowed, refuseForeignRequest } from './auth.js';
import { StartError, resolveConfigPath, uiFiles } from './start-files.js';
import { SECURITY_HEADERS } from './security-headers.js';
import { sendUiFile } from './ui-files.js';
export { StartError as AdminStartError } from './start-files.js';
import { type AdminAccounts, adminAccounts, sessionView } from './account-session.js';
import type { ServerAuth } from '../auth/server-auth.js';
import type { CheckKind } from './checks.js';
import { NO_UPDATES } from '../engine-updates/index.js';
import { siteCheckRunner } from './site-checks.js';
import { type JsonObject, isObject } from './config-file.js';
import { ApiError } from './errors.js';
import { readBody, send, sendError } from './json-io.js';
import { Operations, previewRequest, publishRequest } from './operations.js';
import { RequestTracker, allWork, stopWork } from './server-stop.js';
import { releaseView } from './release-data-updated.js';
import { comparePage } from './compare.js';
import { pageSourceLink } from './source-links.js';
import { SourceChecks, pluginsView, registryOf } from './sources.js';
import { PendingChecks } from './pending.js';
import { siteStatus } from './status.js';
import { projectView, readProject, siteView } from './views.js';
import { cdnView } from './cdn.js';
import { createNewSite } from './new-site.js';
import { WriteLock, readProjectSnapshot, updateShared, updateSite, validateRequest } from './writes.js';
import { previewAddresses, updateAddresses } from './addresses.js';
import type { AdminHistory } from '../history/admin.js';
import { type HistoryListenerOptions, startHistoryListener } from './history-start.js';
import type { Site } from '../sites/config.js';
import { startBackgroundWork } from './background-work.js';
import { OperationDetails } from './operation-details.js';
// ---- Worker B: setup drafts, site-ID rules, storage preparation
import { setting } from '@foliwake/release-formats/brand';
import { siteIdRules } from '../sites/site-id.js';
import { safeDefaults } from './addresses.js';
import { SetupDrafts, defaultDraftsDir } from './drafts.js';
import { Initializations } from './initialize.js';
import { CodeRollout, adminRuntime } from './code-rollout.js';
import { coreHandler } from '../http/rpc.js';
import { needsCsrf, isSessionMediaPath } from '../http/session-media.js';
import { openMediaListener, requireMethod } from './media-listener.js';
import type { Grant } from '../core/index.js';
import { closeUnstarted, openedPeople } from './server-start.js';
import { limitRequestTimes } from '../shared/request-times.js';
// ---- end Worker B

export const DEFAULT_ADMIN_PORT = 8099;
const DEFAULT_UI_DIR = fileURLToPath(new URL('../admin-ui/', import.meta.url));

import { type AdminOptions, type AdminServer, runtimeOptionsOf } from './server-options.js';

export type { AdminOptions, AdminServer };

/** The sites of the configuration that load without problems. */
const usableSites = (state: Awaited<ReturnType<typeof readProject>>): Site[] =>
  state.entries.flatMap((entry) => (entry.site && !entry.problem ? [entry.site] : []));

/** Listens on this computer only; answers the port (`port` 0: a free one). */
async function listenOnLoopback(server: Server, port: number): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  return typeof address === 'object' && address ? address.port : 0;
}

/** The rules for the ID of a new site, by the addresses and the provisioning of the configuration. */
async function siteIdRulesOf(configFile: string) {
  const snapshot = await readProjectSnapshot(configFile);
  const raw = snapshot.exists && !snapshot.parseError && isObject(snapshot.raw) ? snapshot.raw : {};
  return siteIdRules(safeDefaults(raw.addresses), raw.provisioning !== undefined);
}

function decode(value: string | undefined, what: string): string {
  try {
    return decodeURIComponent(value ?? '');
  } catch {
    throw new ApiError(400, 'BAD_REQUEST', `Malformed ${what}.`);
  }
}

export async function startAdminServer(options: AdminOptions): Promise<AdminServer> {
  const configFile = await resolveConfigPath(path.resolve(options.configFile));
  const env = options.env ?? process.env;
  const { create = false, engineUpdates = NO_UPDATES } = options;
  const uiDir = path.resolve(options.uiDir ?? DEFAULT_UI_DIR);
  const checkTimeoutMs = options.checkTimeoutMs ?? 10_000;
  if (!existsSync(configFile)) {
    if (!create) throw new StartError(`${configFile} does not exist. Start with --create to create it from the dashboard.`);
    if (!existsSync(path.dirname(configFile)) || !(await stat(path.dirname(configFile))).isDirectory()) {
      throw new StartError(`The directory ${path.dirname(configFile)} does not exist; create it first.`);
    }
  }
  const files = await uiFiles(uiDir);
  let serverAuth: ServerAuth | null = null;
  let publicOrigin = '';
  const accounts: AdminAccounts = adminAccounts({ auth: () => serverAuth, publicOrigin: () => publicOrigin, trustProxy: options.trustProxy ?? false });
  const lock = new WriteLock(configFile, { waitMs: Number(env.FOLIWAKE_ADMIN_LOCK_WAIT_MS ?? 5000) || 5000 });
  const sourceChecks = new SourceChecks();
  const pendingChecks = new PendingChecks();
  const writeCtx = { file: configFile, env, create };
  let port = 0;
  let history: AdminHistory | null = null;

  const project = async () => readProject(await readProjectSnapshot(configFile), env);
  const syncTimeoutMs = options.syncTimeoutMs ?? (Number(env.FOLIWAKE_ADMIN_SYNC_TIMEOUT_MS) > 0 ? Number(env.FOLIWAKE_ADMIN_SYNC_TIMEOUT_MS) : undefined);
  const operationTimeoutMs = options.operationTimeoutMs ?? (Number(env.FOLIWAKE_ADMIN_OPERATION_TIMEOUT_MS) > 0 ? Number(env.FOLIWAKE_ADMIN_OPERATION_TIMEOUT_MS) : undefined);
  const refreshTimeoutMs = options.refreshTimeoutMs ?? (Number(env.FOLIWAKE_ADMIN_REFRESH_TIMEOUT_MS) > 0 ? Number(env.FOLIWAKE_ADMIN_REFRESH_TIMEOUT_MS) : undefined);
  const operations = new Operations({
    env,
    ...(syncTimeoutMs ? { syncTimeoutMs } : {}),
    ...(operationTimeoutMs ? { operationTimeoutMs } : {}),
    ...(refreshTimeoutMs ? { refreshTimeoutMs } : {}),
    // The configuration is read again right before a selection (as `foliwake source sync` does).
    currentConfigDigest: async (siteId, sourceId) => {
      try {
        const entry = (await project()).entries.find((e) => e.id === siteId);
        return entry?.site?.sources.find((s) => s.id === sourceId)?.configDigest ?? null;
      } catch {
        return null;
      }
    },
  });
  const entryOf = async (siteId: string) => {
    const state = await project();
    const entry = state.entries.find((e) => e.id === siteId);
    if (!entry) throw new ApiError(404, 'SITE_UNKNOWN', `There is no site "${siteId}" in this configuration.`);
    return { state, entry };
  };
  // Core in this process: the configuration's sites, the accounts once auth is open. Each call carries the session's grant.
  const coreRuntime = adminRuntime(async () => usableSites(await project()), runtimeOptionsOf(options, configFile));
  const codeRollout = new CodeRollout(coreRuntime);
  const rpcGrants = new WeakMap<IncomingMessage, Grant>();
  const rpc = coreHandler({ runtime: coreRuntime, basePath: '/api/rpc/', grantOf: (req) => rpcGrants.get(req) ?? null });
  const media = openMediaListener(coreRuntime, options);
  const resolvedSite = async (siteId: string) => {
    const { state, entry } = await entryOf(siteId);
    if (!entry.site || entry.problem) throw new ApiError(422, 'SITE_UNRESOLVED', `The configuration of site "${siteId}" could not be resolved: ${entry.problem?.message ?? 'unknown problem'}`);
    return { state, site: entry.site };
  };
  // ---- Worker B: setup drafts (src/admin/drafts.ts) and storage preparation (src/admin/initialize.ts)
  const draftsDirOption = options.draftsDir ?? setting('ADMIN_DRAFTS_DIR', env);
  const drafts = new SetupDrafts({
    dir: draftsDirOption ? path.resolve(draftsDirOption) : defaultDraftsDir(configFile),
    ctx: writeCtx,
    configLock: lock,
    env,
    checkTimeoutMs,
    operations,
    initializations: new Initializations(),
    resolvedSite: async (siteId) => (await resolvedSite(siteId)).site,
  });
  // ---- end Worker B

  const details = new OperationDetails({ configFile, isOwner: accounts.alive });
  const runCheck = siteCheckRunner({ configFile, checkTimeoutMs, resolvedSite });

  async function api(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const method = req.method ?? 'GET';
    requireMethod(method, pathname);
    // Session, CSRF and Origin are checked BEFORE the body is read.
    const answer = await accounts.session(req);
    if (pathname === '/api/session' && method === 'GET') {
      return send(res, 200, sessionView(answer, () => accounts.signInUrl('/')));
    }
    if (answer.kind === 'refused') throw new ApiError(403, 'FORBIDDEN', answer.message);
    if (answer.kind !== 'signed-in') throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in first (e-mail link).');
    const current = answer.session;
    const core = pathname.startsWith('/api/rpc/'); // its queries too (refuseForeignRequest says why)
    const isMedia = isSessionMediaPath(pathname);
    if (method !== 'GET' || core || needsCsrf(req, pathname)) refuseForeignRequest(req, current.csrf, publicOrigin);
    // Core's procedures with the account's grant; core checks the role.
    if (core) {
      rpcGrants.set(req, current.grant);
      return rpc(req, res);
    }
    // Files of Media, with the account's grant too; their bodies are read by the route.
    if (isMedia) return media.handle(req, res, pathname, current.grant);
    const body = method === 'GET' ? {} : await readBody(req);
    const route = `${method} ${pathname}`;
    if (route === 'POST /api/logout') return accounts.signOut(req, res, current);
    if (!current.grant.installation) throw new ApiError(403, 'INSTALLATION_REQUIRED', 'This part of the dashboard manages the whole installation; this account has no authority over it.');
    const ctx = { ...writeCtx, actor: current.grant.principal };
    if (route === 'GET /api/project') return send(res, 200, projectView(await project()));
    if (route === 'GET /api/plugins') return send(res, 200, pluginsView(await registryOf(env)));
    if (route === 'GET /api/engine-updates') return send(res, 200, engineUpdates.view());
    if (route === 'GET /api/cdn-providers') return send(res, 200, cdnView(await project(), env));
    if (route === 'POST /api/config/validate') return send(res, 200, await validateRequest(ctx, body));
    if (route === 'POST /api/sites') return send(res, 201, await lock.run(() => createNewSite(ctx, body)));
    if (route === 'PUT /api/project/shared') return send(res, 200, await lock.run(() => updateShared(ctx, body)));
    if (route === 'POST /api/addresses/preview') return send(res, 200, await previewAddresses(ctx, body));
    if (route === 'PUT /api/project/addresses') return send(res, 200, await lock.run(() => updateAddresses(ctx, body)));
    // ---- Worker B: setup drafts and site-ID rules (behind the same session/CSRF/Origin checks above)
    if (route === 'GET /api/site-id-rules') return send(res, 200, await siteIdRulesOf(configFile));
    if (pathname === '/api/drafts' || pathname.startsWith('/api/drafts/')) {
      const [status, payload] = await drafts.api({ method, rest: pathname.slice('/api/drafts'.length), body });
      return send(res, status, payload);
    }

    const match = /^\/api\/sites\/([^/]+)(\/.*)?$/.exec(pathname);
    if (match) {
      let siteId: string;
      try {
        siteId = decodeURIComponent(match[1] ?? '');
      } catch {
        throw new ApiError(400, 'BAD_REQUEST', 'Malformed site ID.');
      }
      const rest = match[2] ?? '';
      if (rest === '' && method === 'GET') {
        const { state, entry } = await entryOf(siteId);
        return send(res, 200, await siteView(entry, state, env, sourceChecks));
      }
      if (rest === '' && method === 'PUT') return send(res, 200, await lock.run(() => updateSite(ctx, siteId, body)));
      if (rest === '/status' && method === 'GET') {
        const { entry } = await entryOf(siteId);
        if (!entry.site || entry.problem) return send(res, 200, { available: false, reason: 'The site configuration could not be resolved, so its bucket was not read.' });
        // The deadline aborts the in-flight bucket reads.
        return send(res, 200, await siteStatus({ file: configFile }, entry.site, { signal: AbortSignal.timeout(checkTimeoutMs), timeoutMs: checkTimeoutMs }));
      }
      const sourceCheck = /^\/sources\/([^/]+)\/check$/.exec(rest);
      if (sourceCheck && method === 'POST') {
        const { site } = await resolvedSite(siteId); // unknown site → 404 first
        let sourceId: string;
        try {
          sourceId = decodeURIComponent(sourceCheck[1] ?? '');
        } catch {
          throw new ApiError(400, 'BAD_REQUEST', 'Malformed source ID.');
        }
        return send(res, 200, await sourceChecks.run(site, sourceId, { registry: await registryOf(env), env, timeoutMs: checkTimeoutMs }));
      }
      // Explicit Sync / Preview / Publish as jobs; progress and results by polling `…/operations`.
      if (rest.startsWith('/operation-details')) {
        const { site } = await resolvedSite(siteId);
        const asked = { method, rest: rest.slice('/operation-details'.length), site, session: current };
        return send(res, ...(await details.api(asked, body)));
      }
      if (rest.startsWith('/code-rollout')) return send(res, ...(await codeRollout.api({ method, rest, site: (await resolvedSite(siteId)).site, grant: current.grant }, body)));
      if (rest === '/release' && method === 'GET') {
        const { site } = await resolvedSite(siteId);
        return send(res, 200, await releaseView(site, { runtime: coreRuntime, timeoutMs: checkTimeoutMs, operations }));
      }
      // Pages path strip (design 2026-11-13 §8.1): edits waiting in the sources, read-only, coalesced and cached.
      if (rest === '/pending' && method === 'GET') {
        const { site } = await resolvedSite(siteId);
        const force = new URL(req.url ?? '/', 'http://admin.invalid').searchParams.get('force') === '1';
        return send(res, 200, await pendingChecks.run(site, { registry: await registryOf(env), env, timeoutMs: Math.max(checkTimeoutMs, 60_000), force }));
      }
      // Admin redesign C1/C2: one page's stored live/preview text and its original-source link (read-only).
      const pageRead = /^\/pages\/([^/]+)\/(compare|source-link)$/.exec(rest);
      if (pageRead && method === 'GET') {
        const { site } = await resolvedSite(siteId);
        const pageId = decode(pageRead[1], 'page ID');
        if (pageId === '' || pageId.length > 512 || /[\u0000-\u001f\u007f]/.test(pageId)) throw new ApiError(400, 'BAD_REQUEST', 'Malformed page ID.');
        const signal = AbortSignal.timeout(checkTimeoutMs);
        if (pageRead[2] === 'source-link') return send(res, 200, await pageSourceLink(site, pageId, { signal, timeoutMs: checkTimeoutMs }));
        const expectedPreview = new URL(req.url ?? '/', 'http://admin.invalid').searchParams.get('preview');
        return send(res, 200, await comparePage(site, pageId, { expectedPreview: expectedPreview || null, signal, timeoutMs: checkTimeoutMs }));
      }
      if (rest === '/operations' && method === 'GET') {
        await entryOf(siteId);
        return send(res, 200, { operations: operations.list(siteId) });
      }
      const operation = /^\/operations\/([^/]+)(\/cancel)?$/.exec(rest);
      if (operation && method === 'GET' && !operation[2]) return send(res, 200, operations.get(siteId, decode(operation[1], 'operation ID')));
      if (operation && method === 'POST' && operation[2]) return send(res, 200, operations.cancel(siteId, decode(operation[1], 'operation ID')));
      const sourceSync = /^\/sources\/([^/]+)\/sync$/.exec(rest);
      if (sourceSync && method === 'POST') {
        const { site } = await resolvedSite(siteId);
        const { job, coalesced } = operations.startSync(site, decode(sourceSync[1], 'source ID'), await registryOf(env));
        return send(res, 202, { job, coalesced });
      }
      if (rest === '/preview' && method === 'POST') {
        const { site } = await resolvedSite(siteId);
        const request = previewRequest(body);
        return send(res, 202, { job: operations.startPreview(site, { ...request, registry: await registryOf(env) }) });
      }
      if (rest === '/publish' && method === 'POST') {
        const { site } = await resolvedSite(siteId);
        return send(res, 202, { job: operations.startPublish(site, publishRequest(body)) });
      }
      // ---- Website history (src/history/admin.ts): read-only versions, availability, single-use open grants.
      if (rest === '/history' || rest.startsWith('/history/')) {
        if (!history) throw new ApiError(404, 'HISTORY_DISABLED', 'Website history is not enabled on this admin process.');
        const query = new URL(req.url ?? '/', 'http://admin.invalid').searchParams;
        const [status, payload] = await history.api({ method, rest, siteId, adminSession: current.id, query, body });
        return send(res, status, payload);
      }
      // ---- Worker B: "Prepare storage" — `foliwake init` without bucket creation (src/admin/initialize.ts)
      if (rest === '/initialize' && method === 'POST') {
        const { site } = await resolvedSite(siteId);
        return send(res, 200, await drafts.trackInitialize(site));
      }
      const check = /^\/checks\/(repository|storage-access|storage-write|cdn-cloudflare)$/.exec(rest);
      if (check && method === 'POST') return send(res, 200, await runCheck(siteId, check[1] as CheckKind));
    }
    throw new ApiError(404, 'NOT_FOUND', 'No such API route.');
  }

  const requests = new RequestTracker();
  const server = createServer((req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://admin.invalid').pathname;
    } catch {
      pathname = '/';
    }
    const isApi = pathname === '/api' || pathname.startsWith('/api/');
    if (!hostAllowed(req.headers.host, port, publicOrigin)) {
      // DNS rebinding: refuse before any routing.
      if (isApi) sendError(res, new ApiError(421, 'HOST_REJECTED', 'This host name is not allowed; use http://127.0.0.1:<port>/.'));
      else {
        res.statusCode = 421;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('Misdirected request: use http://127.0.0.1:<port>/');
      }
      return;
    }
    const page = async () => {
      if (await accounts.handleAuthRoute(req, res, pathname)) return;
      await sendUiFile({ dir: uiDir, files }, req, res, pathname);
    };
    const work = isApi ? api(req, res, pathname) : page();
    requests.track(work, res);
    work.catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof ApiError) return sendError(res, error);
      console.error(`foliwake admin: ${req.method} ${pathname} failed: ${error instanceof Error ? error.message : String(error)}`);
      sendError(res, new ApiError(500, 'INTERNAL', 'Unexpected server error; see the admin process output.'));
    });
  });
  limitRequestTimes(server);

  port = await listenOnLoopback(server, options.port ?? DEFAULT_ADMIN_PORT);
  const origin = `http://127.0.0.1:${port}`;
  publicOrigin = options.publicOrigin ?? origin;
  serverAuth = await options.openAuth(publicOrigin).catch((error: unknown) => {
    server.close();
    throw error;
  });
  const people = await openedPeople(serverAuth, publicOrigin, server);
  coreRuntime.people = people;
  const sites = async () => usableSites(await project());
  const background = startBackgroundWork({ configFile, dataDir: options.dataDir ?? null, sites, details });
  // Website history: its own loopback listener, sharing this process's admin sessions (./history-start.ts).
  const historyOptions = options.history === false ? null : (options.history ?? {});
  if (historyOptions) {
    const adminAlive = async (id: string) => accounts.alive(id);
    try {
      history = await startHistoryListener({ options: historyOptions, project, adminAlive, adminOrigin: publicOrigin });
    } catch (error) {
      void background.stop();
      people.close();
      await closeUnstarted(server, serverAuth);
      throw error;
    }
  }
  return {
    server,
    history,
    configFile,
    port,
    origin,
    signInUrl: `${publicOrigin}${accounts.signInUrl('/')}`,
    // Its work first (./server-stop.ts), then what that work uses.
    stopCleaning: background.stopCleaning,
    close: async () => {
      await stopWork(server, requests, allWork(operations, coreRuntime), background.stopCleaning);
      await Promise.all([history?.close(), background.stop(), media.close()]);
      people.close();
      await serverAuth?.close();
    },
  };
}
