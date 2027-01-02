// Single-site listeners and what every listener shares: HTTP or HTTPS, and start-up.
import http, { type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import https from 'node:https';

import { DEFAULT_BRANCH } from '@foliwake/release-formats/branches';
import { MISDIRECTED_TEXT, isLoopbackHost } from '@foliwake/release-formats/hosts';
import { DEFAULT_ORIGIN_HOST, MIN_PREVIEW_TOKEN_LENGTH, assertBindAllowed } from './bind-policy.js';
import { NO_BRANCH_HOST } from './branch-hosts.js';
import { createSiteHandler } from './handler.js';
import { branchHostOf } from './hosts.js';
import {
  type OriginOptions,
  type OriginServer,
  type StartOriginOptions,
  type TlsOptions,
  logToStderr,
} from './options.js';
import { NO_STORE_TEXT_HEADERS } from './responses.js';

export function createHttpServer(tls: TlsOptions | null, listener: RequestListener): OriginServer {
  return tls ? https.createServer({ cert: tls.cert, key: tls.key }, listener) : http.createServer(listener);
}

export function listen<Server extends OriginServer>(server: Server, port: number, host: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}

export function createOrigin({
  store,
  site = 'local',
  channel = 'live',
  authToken = null, // preview only: require HTTP Basic credentials preview:<token>
  tls = null, // { cert, key } PEM: serve HTTPS
  defaultBranch = DEFAULT_BRANCH, // preview only: branch served on plain 127.0.0.1/localhost hosts
  access = null,
  responseCache = null,
  readers = null,
  readerGrants = null,
  assetStreams = null,
  streamLengthHeader = false,
  readLimits = null,
  slices = null,
  liveUrl = null,
  discovery = null,
  log = logToStderr,
}: OriginOptions): OriginServer {
  const handlerOptions = {
    store,
    site,
    channel,
    authToken,
    defaultBranch,
    access,
    responseCache,
    readers,
    readerGrants,
    assetStreams,
    streamLengthHeader,
    readLimits,
    slices,
    liveUrl,
    discovery,
    log,
  };
  const handler = createSiteHandler(handlerOptions);
  const isPreview = channel === 'preview';
  // One store, one site (the Worker origin, tests): live ignores Host; preview reads `<label>.localhost`.
  // A preview without a strong token is loopback-only and answers loopback
  // names only, before any draft is read (DNS rebinding). An empty or
  // short token does not count: a rebinding page can send it itself.
  const strongToken = typeof authToken === 'string' && authToken.length >= MIN_PREVIEW_TOKEN_LENGTH;
  const listener = (req: IncomingMessage, res: ServerResponse): void => {
    if (isPreview && !strongToken && !isLoopbackHost(req.headers.host)) {
      res.writeHead(421, NO_STORE_TEXT_HEADERS);
      res.end(req.method === 'HEAD' ? undefined : MISDIRECTED_TEXT);
      return;
    }
    handler.handle(req, res, isPreview ? branchHostOf(req.headers.host) : NO_BRANCH_HOST);
  };
  return createHttpServer(tls, listener);
}

export function startOrigin({
  port,
  host = DEFAULT_ORIGIN_HOST,
  ...options
}: StartOriginOptions): Promise<OriginServer> {
  assertBindAllowed({ host, ...options });
  return listen(createOrigin(options), port, host);
}
