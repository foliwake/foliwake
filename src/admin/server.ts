// `foliwake admin`: one
// listener on 127.0.0.1 serving the built dashboard (dist/admin-ui, only the
// files named in its Vite manifest) and the JSON management API under /api.
//
// Order of checks for every request: Host (421) → route → session (401) →
// CSRF header + same Origin for non-GET (403). Every response carries
// no-store, nosniff, same-origin referrer (no-referrer makes forms post `Origin: null`), DENY, CSP; no CORS.
// The configuration file is fixed for the process lifetime.
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Env } from '@foliwake/release-formats/brand';
import { hostAllowed, refuseForeignRequest } from './auth.js';
import { CONTENT_TYPES, StartError, resolveConfigPath, uiFiles } from './start-files.js';
export { StartError as AdminStartError } from './start-files.js';
import { type AdminAccounts, adminAccounts } from './account-session.js';
import type { ServerAuth } from '../auth/server-auth.js';
import type { CheckKind } from './checks.js';
import { siteCheckRunner } from './site-checks.js';
import { type JsonObject, isObject } from './config-file.js';
import { ApiError } from './errors.js';
import { readBody, send, sendError } from './json-io.js';
import { Operations, previewRequest, publishRequest } from './operations.js';
import { RequestTracker, stopWork } from './server-stop.js';
import { siteRelease } from './release.js';
import { comparePage } from './compare.js';
import { pageSourceLink } from './source-links.js';
import { SourceChecks, pluginsView, registryOf } from './sources.js';
import { PendingChecks } from './pending.js';
import { siteStatus } from './status.js';
import { projectView, readProject, siteView } from './views.js';
import { cdnView } from './cdn.js';
import { WriteLock, createSite, readProjectSnapshot, updateShared, updateSite, validateRequest } from './writes.js';
import { previewAddresses, updateAddresses } from './addresses.js';
import type { AdminHistory } from '../history/admin.js';
import { type HistoryListenerOptions, startHistoryListener } from './history-start.js';
import { cachePurger, needsRefreshRunner } from '../cdn/purger.js';
import { assertCredentials, type Site } from '../sites/config.js';
import { createSiteContext } from '../sites/context.js';
import { pendingRefreshes } from './release-delivery.js';
import { type RefreshRetry, type RefreshRetrySite, startRefreshRetry } from './refresh-retry.js';
// ---- Worker B: setup drafts, site-ID rules, storage preparation
import { setting } from '@foliwake/release-formats/brand';
import { siteIdRules } from '../sites/site-id.js';
import { safeDefaults } from './addresses.js';
import { SetupDrafts, defaultDraftsDir } from './drafts.js';
import { Initializations } from './initialize.js';
import { CodeRollout, adminRuntime } from './code-rollout.js';
import { coreHandler } from '../http/rpc.js';
import type { Grant } from '../core/index.js';
import { noMail } from '../auth/mail.js';
import { openPeople } from '../accounts/people.js';
// ---- end Worker B

export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
});

export const DEFAULT_ADMIN_PORT = 8099;
const DEFAULT_UI_DIR = fileURLToPath(new URL('../admin-ui/', import.meta.url));

export interface AdminOptions {
  /** Absolute path of the configuration file (fixed for the process lifetime). */
  configFile: string;
  port?: number;
  /** `--create`: the file may not exist yet; the first saved site creates it. */
  create?: boolean;
  /** Opens the server's accounts and sign-in for its public origin, known once bound (src/auth/server-auth.ts). */
  openAuth: (publicOrigin: string) => Promise<ServerAuth>;
  /** Where browsers reach the dashboard (behind a gateway); default http://127.0.0.1:<port>. Behind it, `trustProxy`: limits key by X-Forwarded-For. */
  publicOrigin?: string;
  trustProxy?: boolean;
  env?: Env;
  /** Built dashboard (default: dist/admin-ui next to this module). */
  uiDir?: string;
  checkTimeoutMs?: number;
  /** Bound of one dashboard sync (default FOLIWAKE_ADMIN_SYNC_TIMEOUT_MS, else the coordinator's 10 min). */
  syncTimeoutMs?: number;
  /** Deadline of one dashboard preview/publication, queue wait included (default FOLIWAKE_ADMIN_OPERATION_TIMEOUT_MS, else 15 min). */
  operationTimeoutMs?: number;
  /** Bound of a dashboard publication's wait for its own cache refresh (default FOLIWAKE_ADMIN_REFRESH_TIMEOUT_MS, else the settle delay + 30 s). */
  refreshTimeoutMs?: number;
  /** Website history listener (./history-start.ts); `false`: no history. */
  history?: HistoryListenerOptions | false;
  /**
   * Setup drafts directory (`--drafts-dir`; default FOLIWAKE_ADMIN_DRAFTS_DIR, else
   * `<configDir>/.<configBasename>.admin-drafts/`). Created 0700 on first use; files 0600.
   */
  draftsDir?: string;
}

export interface AdminServer {
  server: Server;
  /** The website history listener (null when disabled). */
  history: AdminHistory | null;
  /** The real path of the configuration file (symlinks resolved at start). */
  configFile: string;
  port: number;
  origin: string;
  /** Where a browser signs in. */
  signInUrl: string;
  close(): Promise<void>;
}

function refreshRetrySiteOf(configFile: string, site: Site): RefreshRetrySite {
  async function runQueue(timeoutMs: number) {
    assertCredentials({ file: configFile }, site);
    const ctx = await createSiteContext(site, { purger: await cachePurger(site), ensure: false });
    try {
      const publisher = await ctx.openPublisher({ requireBinding: true });
      return await publisher.runInvalidations({ wait: true, timeoutMs });
    } finally {
      ctx.close();
    }
  }
  return { id: site.id, pending: () => pendingRefreshes(site.dbPath), runQueue };
}

export async function startAdminServer(options: AdminOptions): Promise<AdminServer> {
  const configFile = await resolveConfigPath(path.resolve(options.configFile));
  const env = options.env ?? process.env;
  const create = options.create ?? false;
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
  const coreRuntime = adminRuntime(async () => (await project()).entries.flatMap((entry) => (entry.site && !entry.problem ? [entry.site] : [])), { configFile });
  const codeRollout = new CodeRollout(coreRuntime);
  const rpcGrants = new WeakMap<IncomingMessage, Grant>();
  const rpc = coreHandler({ runtime: coreRuntime, basePath: '/api/rpc/', grantOf: (req) => rpcGrants.get(req) ?? null });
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

  const runCheck = siteCheckRunner({ configFile, checkTimeoutMs, resolvedSite });

  async function api(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'POST' && method !== 'PUT') throw new ApiError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
    // Session, CSRF and Origin are checked BEFORE the body is read.
    const answer = await accounts.session(req);
    if (pathname === '/api/session' && method === 'GET') {
      if (answer.kind === 'signed-in') return send(res, 200, { authenticated: true, csrf: answer.session.csrf, email: answer.session.email, installation: answer.session.grant.installation });
      return send(res, 200, { authenticated: false, signIn: accounts.signInUrl('/'), ...(answer.kind === 'refused' ? { error: answer.message } : {}) });
    }
    if (answer.kind === 'refused') throw new ApiError(403, 'FORBIDDEN', answer.message);
    if (answer.kind !== 'signed-in') throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in first (e-mail link).');
    const current = answer.session;
    const core = pathname.startsWith('/api/rpc/'); // its queries too (refuseForeignRequest says why)
    if (method !== 'GET' || core) refuseForeignRequest(req, current.csrf, publicOrigin);
    // Core's procedures with the account's grant; core checks the role.
    if (core) {
      rpcGrants.set(req, current.grant);
      return rpc(req, res);
    }
    const body = method === 'GET' ? {} : await readBody(req);
    const route = `${method} ${pathname}`;
    if (route === 'POST /api/logout') return accounts.signOut(req, res, current);
    if (!current.grant.installation) throw new ApiError(403, 'INSTALLATION_REQUIRED', 'This part of the dashboard manages the whole installation; this account has no authority over it.');
    const ctx = { ...writeCtx, actor: current.grant.principal };
    if (route === 'GET /api/project') return send(res, 200, projectView(await project()));
    if (route === 'GET /api/plugins') return send(res, 200, pluginsView(await registryOf(env)));
    if (route === 'GET /api/cdn-providers') return send(res, 200, cdnView(await project(), env));
    if (route === 'POST /api/config/validate') return send(res, 200, await validateRequest(ctx, body));
    if (route === 'POST /api/sites') return send(res, 201, await lock.run(() => createSite(ctx, body)));
    if (route === 'PUT /api/project/shared') return send(res, 200, await lock.run(() => updateShared(ctx, body)));
    if (route === 'POST /api/addresses/preview') return send(res, 200, await previewAddresses(ctx, body));
    if (route === 'PUT /api/project/addresses') return send(res, 200, await lock.run(() => updateAddresses(ctx, body)));
    // ---- Worker B: setup drafts and site-ID rules (behind the same session/CSRF/Origin checks above)
    if (route === 'GET /api/site-id-rules') {
      const snapshot = await readProjectSnapshot(configFile);
      const raw = snapshot.exists && !snapshot.parseError && isObject(snapshot.raw) ? snapshot.raw : {};
      return send(res, 200, siteIdRules(safeDefaults(raw.addresses), raw.provisioning !== undefined));
    }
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
      const decode = (value: string | undefined, what: string): string => {
        try {
          return decodeURIComponent(value ?? '');
        } catch {
          throw new ApiError(400, 'BAD_REQUEST', `Malformed ${what}.`);
        }
      };
      if (rest.startsWith('/code-rollout')) return send(res, ...(await codeRollout.api({ method, rest, site: (await resolvedSite(siteId)).site, grant: current.grant }, body)));
      if (rest === '/release' && method === 'GET') {
        const { site } = await resolvedSite(siteId);
        return send(res, 200, await siteRelease(site, { signal: AbortSignal.timeout(checkTimeoutMs), timeoutMs: checkTimeoutMs, jobs: operations.list(siteId) }));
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

  async function ui(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.statusCode = 405;
      res.end();
      return;
    }
    const name = pathname === '/' ? 'index.html' : pathname.slice(1);
    if (!files.has(name)) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Not found');
      return;
    }
    const bytes = await readFile(path.join(uiDir, name));
    res.statusCode = 200;
    res.setHeader('Content-Type', CONTENT_TYPES[path.extname(name)] ?? 'application/octet-stream');
    res.setHeader('Content-Length', bytes.length);
    res.end(req.method === 'HEAD' ? undefined : bytes);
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
    const work = isApi ? api(req, res, pathname) : accounts.handleAuthRoute(req, res, pathname).then((done) => (done ? undefined : ui(req, res, pathname)));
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
  server.headersTimeout = 20_000;
  server.requestTimeout = 60_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? DEFAULT_ADMIN_PORT, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  port = typeof address === 'object' && address ? address.port : 0;
  const origin = `http://127.0.0.1:${port}`;
  publicOrigin = options.publicOrigin ?? origin;
  serverAuth = await options.openAuth(publicOrigin).catch((error: unknown) => {
    server.close();
    throw error;
  });
  const people = openPeople({ accounts: serverAuth.accounts, accountsFile: serverAuth.accountsFile, mail: serverAuth.mail === noMail ? null : serverAuth.mail, signIn: `${publicOrigin}${serverAuth.adapter.signInUrl('/')}` });
  coreRuntime.people = people;
  const refreshRetry: RefreshRetry = startRefreshRetry({
    sites: async () => {
      const usable = (await project()).entries.filter((entry) => entry.site && !entry.problem);
      const queued = usable.map((entry) => entry.site as Site).filter(needsRefreshRunner);
      return queued.map((site) => refreshRetrySiteOf(configFile, site));
    },
  });
  // Website history: its own loopback listener, sharing this process's admin sessions (./history-start.ts).
  const historyOptions = options.history === false ? null : (options.history ?? {});
  if (historyOptions) {
    const adminAlive = async (id: string) => accounts.alive(id);
    try {
      history = await startHistoryListener({ options: historyOptions, project, adminAlive, adminOrigin: publicOrigin });
    } catch (error) {
      void refreshRetry.stop();
      server.close();
      server.closeAllConnections();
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
    close: async () => {
      await stopWork(server, requests, operations);
      await Promise.all([history?.close(), refreshRetry.stop()]);
      people.close();
      await serverAuth?.close();
    },
  };
}
