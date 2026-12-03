// Which part of `foliwake server` answers a request on its one port (routes.ts decides by Host and path),
// handed over in process. Moved out of server.ts, with the author's view added.
import type { IncomingMessage, Server, ServerResponse } from 'node:http';

import { traceRequest } from '../../observability/traces.js';
import type { OriginSet } from './origins.js';
import type { PreviewGate } from './preview-gate.js';
import { type RouteTable, routeOf } from './routes.js';
import type { ServerIntegration } from './integration.js';

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;

export interface Parts {
  api: { server: Server };
  admin: { server: Server; history?: { service: { listener: Handler } } | null };
  gate: PreviewGate;
  origins: OriginSet;
  integration: ServerIntegration | null;
  authorView: Handler;
}

export function createDispatch(parts: Parts, table: RouteTable): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const { api, admin, gate, origins, integration, authorView } = parts;
  return async function dispatch(req, res) {
    const pathname = (req.url ?? '/').split('?')[0];
    switch (routeOf(req.headers.host, pathname, table, req.headers.authorization)) {
      case 'api':
        return void api.server.emit('request', req, res);
      case 'admin':
        return void admin.server.emit('request', req, res);
      case 'preview-access':
        return gate.access(req, res);
      case 'preview-enter':
        return gate.enter(req, res);
      case 'preview-view':
        return authorView(req, res);
      // Site requests: traced only for the share FOLIWAKE_TRACE_ORIGIN_RATIO asks for (default none).
      case 'preview':
        if (await gate.pass(req, res)) traceRequest('origin.preview', res, () => origins.preview(req, res));
        return;
      case 'history':
        return admin.history?.service.listener(req, res);
      case 'integration':
        return integration?.handle(req, res);
      case 'live':
        return traceRequest('origin.live', res, () => origins.live(req, res));
      default:
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Malformed Host\n');
    }
  };
}
