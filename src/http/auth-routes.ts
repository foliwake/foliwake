// `/api/auth/*`: the CLI's side of the device flow and logout. JSON bodies and
// bearer tokens only; no cookie is read here.
import type { IncomingMessage, ServerResponse } from 'node:http';

import { type DeviceFlow, label } from './device-flow.js';
import { RateLimit } from '../shared/rate-limit.js';
import { HttpRefusal, bearerOf, readJson, sendJson } from './wire.js';

export interface AuthRoutesOptions {
  flow: DeviceFlow;
  publicOrigin: string;
  clientKey: (req: IncomingMessage) => string;
}

export function authRoutes({ flow, publicOrigin, clientKey }: AuthRoutesOptions) {
  const starts = new RateLimit(10, 60_000);

  return async function handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    if (!pathname.startsWith('/api/auth/')) return false;
    if (req.method !== 'POST') throw new HttpRefusal(405, 'METHOD_NOT_ALLOWED', 'Use POST.');

    if (pathname === '/api/auth/device/code') {
      if (!starts.hit(clientKey(req))) throw new HttpRefusal(429, 'RATE_LIMITED', 'Too many sign-ins started from this address; wait a minute.');
      const body = await readJson(req);
      const client = label(body.client, 'unknown client');
      const started = flow.start(client, label(body.host, 'unknown computer'), clientKey(req));
      if ('error' in started) throw new HttpRefusal(503, 'BUSY', 'Too many sign-ins are waiting; try again later.');
      const verificationUri = `${publicOrigin}/device`;
      sendJson(res, 200, {
        device_code: started.deviceCode,
        user_code: started.userCode,
        verification_uri: verificationUri,
        // Without the code: a link that carries it could be sent to someone else to approve. The person types
        // the code their own terminal shows; clients that open this field keep working.
        verification_uri_complete: verificationUri,
        expires_in: started.expiresInS,
        interval: started.intervalS,
      });
      return true;
    }

    if (pathname === '/api/auth/device/token') {
      const body = await readJson(req);
      const result = flow.poll(body.device_code);
      if ('error' in result) sendJson(res, 400, { error: result.error });
      else sendJson(res, 200, { access_token: result.token, token_type: 'Bearer', expires_in: result.expiresInS, ...(result.email ? { account_email: result.email } : {}) });
      return true;
    }

    if (pathname === '/api/auth/logout') {
      const token = bearerOf(req);
      if (!token) throw new HttpRefusal(401, 'UNAUTHENTICATED', 'Send the token to revoke as a bearer token.');
      flow.revoke(token);
      sendJson(res, 204);
      return true;
    }

    throw new HttpRefusal(404, 'NOT_FOUND', 'There is no such route.');
  };
}
