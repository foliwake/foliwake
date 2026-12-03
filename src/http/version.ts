// `GET /api/version`: what a client checks before it relies on core over HTTP. No sign-in needed:
// it says the API version, the engine and the contract digest (the open CLI's
// `@foliwake/core-contract` carries the same digest), nothing about sites or accounts.
import type { IncomingMessage, ServerResponse } from 'node:http';

import { CORE_API, contractDigest } from '../core/contract.js';
import { engineIdentity } from '../shared/engine-identity.js';
import { HttpRefusal, sendJson } from './wire.js';

export const VERSION_PATH = '/api/version';

export interface ApiVersion {
  api: number;
  engine: string;
  build: string | null;
  contract: string;
}

let digest: string | null = null;

/** The answer of `GET /api/version`; the digest is computed once. */
export function apiVersion(): ApiVersion {
  digest ??= contractDigest();
  const { version, build } = engineIdentity();
  return { api: CORE_API, engine: version, build, contract: digest };
}

export function versionRoute() {
  return async function handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    if (pathname !== VERSION_PATH) return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      throw new HttpRefusal(405, 'METHOD_NOT_ALLOWED', 'Use GET.');
    }
    sendJson(res, 200, apiVersion());
    return true;
  };
}
