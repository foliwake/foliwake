// `GET /api/version`: what a client checks before it relies on core over HTTP. No sign-in needed:
// it says the API version, the engine and the contract digest (the open CLI's
// `@foliwake/core-contract` carries the same digest), nothing about sites or accounts. Anybody may ask, so `engine` is
// the version of package.json, which no release changes: the exact engine is for those who have signed in. No key is
// looked at, so the answer does not wait for the accounts.
import type { IncomingMessage, ServerResponse } from 'node:http';

import { CORE_API, contractDigest } from '../core/contract.js';
import { engineIdentity, packageVersion } from '../shared/engine-identity.js';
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
  return { api: CORE_API, engine: packageVersion(), build: engineIdentity().build, contract: digest };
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
