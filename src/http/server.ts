// The API listener: core over HTTP (`/api/rpc`, its version at `/api/version`), the CLI's sign-in
// (`/api/auth/*`), the approval page (`/device`) and the authentication
// adapter's own routes (`/auth/*`). It binds loopback; a gateway in front gives
// it its public origin.
//
// Order of checks for every request: Host (421) → route → the route's own
// authentication. There are no CORS headers.
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';

import type { ServerAuth } from '../auth/server-auth.js';
import { type CoreRuntime, closeCore } from '../core/index.js';
import type { Grant } from '../core/grants.js';
import { approvalRoutes } from './approval-routes.js';
import { authRoutes } from './auth-routes.js';
import { DEFAULT_DEVICE_FLOW, DeviceFlow, type DeviceFlowOptions } from './device-flow.js';
import { BodyTooLarge, sendResponse, toRequest } from '../auth/node-bridge.js';
import { LargeChecks } from '../files/upload/large-checks.js';
import { type FilesRoutesOptions, filesRoutes } from './files-routes.js';
import { mediaRoutes } from './media-routes.js';
import { rpcRoute } from './rpc.js';
import { versionRoute } from './version.js';
import { openKeyStores, openPeople } from '../accounts/people.js';
import { noMail } from '../auth/mail.js';
import { limitRequestTimes } from '../shared/request-times.js';
import { HttpRefusal, SECURITY_HEADERS, clientKeyFor, sendJson } from './wire.js';

export const DEFAULT_API_PORT = 8098;

export interface ApiServerOptions {
  runtime: CoreRuntime;
  /**
   * Opens the server's accounts and authentication adapter (src/auth/server-auth.ts) for the
   * public origin, known once the listener is bound. The listener closes it.
   */
  openAuth: (publicOrigin: string) => Promise<ServerAuth>;
  port?: number;
  /** Where browsers and the CLI reach this listener (https://… behind a gateway). Default: http://127.0.0.1:<port>. */
  publicOrigin?: string;
  /** Behind a gateway: the client address is the last `X-Forwarded-For` entry. */
  trustProxy?: boolean;
  /** Operator warnings, such as an untrusted proxy in front (default: stderr). */
  warn?: (message: string) => void;
  deviceFlow?: Partial<DeviceFlowOptions>;
  /**
   * The upload routes' site resolver, part size, clock and checks (tests); absent: the defaults. The listener ends the
   * checks it opened itself when it closes; whoever passes `largeChecks` closes them.
   */
  files?: Partial<Omit<FilesRoutesOptions, 'runtime' | 'publicOrigin' | 'grantOf' | 'mayCall'>>;
}

export interface ApiServer {
  server: Server;
  port: number;
  publicOrigin: string;
  /**
   * The grant of a sign-in key (`Bearer fwk_…`) as core would get it; null when the key is not valid.
   * An expired CI key (`fwci_…`) throws CI_KEY_EXPIRED instead.
   */
  grantOf(key: string): Grant | null;
  close(): Promise<void>;
}

/** The origin a public origin option names, or a refusal: no path, query or credentials. */
export function originOf(value: string): string {
  const url = new URL(value);
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new TypeError(
      `The public origin must be an http(s) origin without a path, such as https://foliwake.example; got ${value}.`,
    );
  }
  return url.origin;
}

type Route = (req: IncomingMessage, res: ServerResponse, pathname: string, search: URLSearchParams) => Promise<boolean>;

/** The adapter's own routes; the client address it rate-limits by is the one this listener saw. */
function adapterRoute(auth: ServerAuth, publicOrigin: string, clientKey: (req: IncomingMessage) => string): Route {
  return async (req, res, pathname) => {
    if (pathname !== '/auth' && !pathname.startsWith('/auth/')) return false;
    const request = await toRequest(req, publicOrigin, { withBody: true }).catch((error: unknown) => {
      throw error instanceof BodyTooLarge ? new HttpRefusal(413, 'BODY_TOO_LARGE', error.message) : error;
    });
    const response = await auth.adapter.handle(request, clientKey(req));
    if (!response) throw new HttpRefusal(404, 'NOT_FOUND', 'There is no such route.');
    await sendResponse(res, response);
    return true;
  };
}

/** Every route of the listener, in the order they are asked. */
function apiRoutes(
  runtime: CoreRuntime,
  flow: DeviceFlow,
  auth: ServerAuth,
  publicOrigin: string,
  clientKey: (req: IncomingMessage) => string,
  files: ApiServerOptions['files'] & Pick<FilesRoutesOptions, 'largeChecks'>,
): Route[] {
  const grantOf = (key: string) => flow.grantOf(key);
  const mayCall = (key: string, procedure: string) => flow.mayCall(key, procedure);
  return [
    versionRoute(),
    rpcRoute({ runtime, grantOf, mayCall }),
    filesRoutes({ runtime, publicOrigin, grantOf, mayCall, ...files }),
    mediaRoutes({ runtime, grantOf, mayCall }),
    authRoutes({ flow, publicOrigin, clientKey }),
    approvalRoutes({ flow, adapter: auth.adapter, accounts: auth.accounts, publicOrigin, clientKey }),
    adapterRoute(auth, publicOrigin, clientKey),
  ];
}

// Answers a request whose route failed: a refusal as it is, anything else as an internal error that the log explains.
function sendFailure(runtime: CoreRuntime, req: IncomingMessage, res: ServerResponse, error: unknown): void {
  if (res.headersSent) return void res.destroy();
  if (error instanceof HttpRefusal)
    return sendJson(res, error.status, { error: { code: error.code, message: error.message } });
  runtime.logDetail(`api ${req.method} failed: ${error instanceof Error ? error.stack : String(error)}`);
  sendJson(res, 500, { error: { code: 'INTERNAL', message: 'Unexpected server error.' } });
}

/** The checks of large files of this process; why one ended without a verdict goes to the log. */
function openLargeChecks(runtime: CoreRuntime): LargeChecks {
  const onUnfinished = (error: unknown) =>
    runtime.logDetail(`check of a large file not finished: ${error instanceof Error ? error.stack : String(error)}`);
  return new LargeChecks({ onUnfinished });
}

/** Binds the listener to loopback; the port it got. */
async function listen(server: Server, port: number): Promise<number> {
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

type KeyStores = ReturnType<typeof openKeyStores>;

function closeStores(stores: KeyStores | null): void {
  stores?.keys.close();
  stores?.ciKeys.close();
}

/** Members, invitations and CLI keys for core's `org.*` and `account.*`. */
const peopleOf = (auth: ServerAuth, publicOrigin: string) =>
  openPeople({
    accounts: auth.accounts,
    accountsFile: auth.accountsFile,
    mail: auth.mail === noMail ? null : auth.mail,
    signIn: `${publicOrigin}${auth.adapter.signInUrl('/device')}`,
  });

export async function startApiServer(options: ApiServerOptions): Promise<ApiServer> {
  const configuredOrigin = options.publicOrigin === undefined ? null : originOf(options.publicOrigin);
  const trustProxy = options.trustProxy ?? false;
  const clientKey = clientKeyFor(trustProxy, options.warn ?? ((message) => console.error(`foliwake api: ${message}`)));
  let port = 0;
  let publicOrigin = '';
  let routes: Route[] = [];
  let auth: ServerAuth | null = null;
  let stores: KeyStores | null = null;
  let people: ReturnType<typeof openPeople> | null = null;

  const hostAllowed = (host: string | undefined) =>
    host === new URL(publicOrigin).host ||
    host === `127.0.0.1:${port}` ||
    host === `localhost:${port}` ||
    host === `[::1]:${port}`;

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://api.invalid');
    if (!hostAllowed(req.headers.host)) throw new HttpRefusal(421, 'HOST_REJECTED', 'This host name is not allowed.');
    for (const handle of routes) if (await handle(req, res, url.pathname, url.searchParams)) return;
    throw new HttpRefusal(404, 'NOT_FOUND', 'There is no such route.');
  }

  const server = createServer((req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    route(req, res).catch((error: unknown) => sendFailure(options.runtime, req, res, error));
  });
  limitRequestTimes(server);

  try {
    port = await listen(server, options.port ?? DEFAULT_API_PORT);
    publicOrigin = configuredOrigin ?? `http://127.0.0.1:${port}`;
    auth = await options.openAuth(publicOrigin);
    stores = openKeyStores(auth.accountsFile);
    people = options.runtime.people ? null : peopleOf(auth, publicOrigin);
  } catch (error) {
    server.close();
    closeStores(stores);
    await auth?.close();
    throw error;
  }
  if (people) options.runtime.people = people;
  const flowOptions = { ...DEFAULT_DEVICE_FLOW, ...options.deviceFlow };
  const flow = new DeviceFlow(stores.keys, auth.accounts, flowOptions, Date.now, stores.ciKeys);
  const largeChecks = openLargeChecks(options.runtime);
  const files = { largeChecks, ...options.files };
  routes = apiRoutes(options.runtime, flow, auth, publicOrigin, clientKey, files);

  return {
    server,
    port,
    publicOrigin,
    grantOf: (key) => flow.grantOf(key),
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await largeChecks.close();
      // Takes no new core work and waits for what runs (the executor of this runtime).
      await closeCore(options.runtime);
      closeStores(stores);
      if (people) {
        delete options.runtime.people;
        people.close();
      }
      await auth?.close();
    },
  };
}
