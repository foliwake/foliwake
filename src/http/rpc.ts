// `/api/rpc/*`: the whole core router over tRPC's HTTP wire. A request becomes
// the same context an in-process caller builds: the runtime and a grant, here
// from the bearer token. No bearer is a null grant; a bad one is refused.
//
// The handler resolves only when the procedure has finished (tRPC's resolveResponse awaits it,
// also after the client has gone): a stopping server that waits for its requests waits for their
// procedures (src/admin/server-stop.ts). tRPC's own node handler settles before that.
import type { IncomingMessage, ServerResponse } from 'node:http';

import { createURL, incomingMessageToRequest } from '@trpc/server/adapters/node-http';
import { resolveResponse } from '@trpc/server/http';

import {
  type CoreContext,
  CoreFailure,
  type CoreRuntime,
  type Grant,
  coreRouter,
  refusal,
  requireBatchable,
} from '../core/index.js';
import { bearerOf } from './wire.js';

export const RPC_BASE = '/api/rpc/';
const MAX_BODY_BYTES = 1_000_000;

/** Writes tRPC's answer (JSON: the clients use plain, unbatched, unstreamed links) to `res`. */
async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => res.setHeader(name, value));
  res.end(Buffer.from(await response.arrayBuffer()));
}

/** The header a CLI names itself and its version in (`@foliwake/cli/0.6.0`, `foliwake-engine/0.0.0`). */
export const CLI_HEADER = 'x-foliwake-cli';

/** The client a request names, cut to a printable length; null when it names none. */
export function cliOf(req: IncomingMessage): string | null {
  const value = req.headers[CLI_HEADER];
  if (typeof value !== 'string' || value === '') return null;
  return value.replace(/[^\w@./+-]/g, '?').slice(0, 64);
}

/**
 * Logs each client version once per process, so an operator sees which CLIs call this server,
 * and every call of an operation this server does not have, with the client that made it.
 */
function clientLog(runtime: CoreRuntime) {
  const seen = new Set<string>();
  return {
    request(cli: string | null): void {
      if (cli === null || seen.has(cli) || seen.size >= 100) return;
      seen.add(cli);
      runtime.logDetail(`rpc: first request from ${cli}`);
    },
    unknown(path: string | undefined, cli: string | null): void {
      runtime.logDetail(`rpc ${path ?? '?'}: no such procedure (client ${cli ?? 'unnamed'})`);
    },
  };
}

export interface CoreHandlerOptions {
  runtime: CoreRuntime;
  basePath: string;
  grantOf: (req: IncomingMessage) => Grant | null;
  /** Whether the class of the request's key may call a procedure; absent: any. */
  keyMayCall?: (req: IncomingMessage, procedure: string) => boolean;
}

/** Core's router on tRPC's HTTP wire under `basePath`, each request with the grant `grantOf` gives it. */
export function coreHandler({ runtime, basePath, grantOf, keyMayCall = () => true }: CoreHandlerOptions) {
  const clients = clientLog(runtime);
  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const cli = cliOf(req);
    clients.request(cli);
    const response = await resolveResponse({
      router: coreRouter,
      req: incomingMessageToRequest(req, res, { maxBodySize: MAX_BODY_BYTES }),
      path: createURL(req).pathname.slice(basePath.length),
      error: null,
      // An error here answers every call of the request, and none of its procedures runs.
      createContext: async ({ info }): Promise<CoreContext> => {
        if (info.isBatchCall) requireBatchable(info.calls.map((call) => call.path));
        return { runtime, grant: grantOf(req), keyMayCall: (procedure) => keyMayCall(req, procedure) };
      },
      onError: ({ error, path }) => {
        if (error.code === 'NOT_FOUND' && !(error instanceof CoreFailure)) clients.unknown(path, cli);
        if (error.code === 'INTERNAL_SERVER_ERROR') runtime.logDetail(`rpc ${path ?? '?'}: ${String((error.cause ?? error).stack ?? error)}`);
      },
    });
    await writeResponse(res, response);
  };
}

const keyForbids = () =>
  refusal('KEY_FORBIDS', 'forbidden', 'This sign-in key may not call this operation; use the CLI or the dashboard.');

/** The procedure a request names (`authors.locate`), from its path under RPC_BASE. */
const procedureOf = (req: IncomingMessage): string => createURL(req).pathname.slice(RPC_BASE.length);

export interface RpcRouteOptions {
  runtime: CoreRuntime;
  grantOf: (token: string) => Grant | null;
  /** Whether the token's key class may call the procedure (./key-classes.ts); absent: every one. */
  mayCall?: (token: string, procedure: string) => boolean;
}

export function rpcRoute({ runtime, grantOf, mayCall = () => true }: RpcRouteOptions) {
  const handler = coreHandler({
    runtime,
    basePath: RPC_BASE,
    keyMayCall: (req, procedure) => {
      const token = bearerOf(req);
      return token != null && mayCall(token, procedure);
    },
    grantOf: (req) => {
      const token = bearerOf(req);
      if (token == null) return null;
      const grant = grantOf(token);
      if (grant == null) throw refusal('TOKEN_INVALID', 'unauthorized', 'The sign-in token is not valid, has expired or was revoked; sign in again.');
      if (!mayCall(token, procedureOf(req))) throw keyForbids();
      return grant;
    },
  });

  return async function handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    if (!pathname.startsWith(RPC_BASE)) return false;
    await handler(req, res);
    return true;
  };
}
