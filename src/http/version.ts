// `GET /api/version`: what a client checks before it relies on core over HTTP. No sign-in needed, and none asked
// for: a stranger, and a key that is not valid, get the version of package.json, which says nothing about the
// release or the commit. Only a valid sign-in key gets the engine as people read it.
// The answer has the API version, the engine and the contract digest (the open CLI's
// `@foliwake/core-contract` carries the same digest), nothing about sites or accounts.
import type { IncomingMessage, ServerResponse } from 'node:http';

import { CORE_API, contractDigest } from '../core/contract.js';
import { CoreFailure } from '../core/errors.js';
import type { Grant } from '../core/grants.js';
import { engineIdentity, packageVersion } from '../shared/engine-identity.js';
import { HttpRefusal, bearerOf, sendJson } from './wire.js';

export const VERSION_PATH = '/api/version';

export interface ApiVersion {
  api: number;
  engine: string;
  build: string | null;
  contract: string;
}

let digest: string | null = null;

/** The answer of `GET /api/version`; the digest is computed once. */
export function apiVersion(isSignedIn: boolean): ApiVersion {
  digest ??= contractDigest();
  const { version, build } = engineIdentity();
  return { api: CORE_API, engine: isSignedIn ? version : packageVersion(), build, contract: digest };
}

/** An expired key is refused elsewhere; here it is a stranger's. */
function isValidKey(req: IncomingMessage, grantOf: (key: string) => Grant | null): boolean {
  const key = bearerOf(req);
  if (key === null) return false;
  try {
    return grantOf(key) !== null;
  } catch (error) {
    if (error instanceof CoreFailure) return false;
    throw error;
  }
}

export function versionRoute(grantOf: (key: string) => Grant | null) {
  return async function handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    if (pathname !== VERSION_PATH) return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      throw new HttpRefusal(405, 'METHOD_NOT_ALLOWED', 'Use GET.');
    }
    sendJson(res, 200, apiVersion(isValidKey(req, grantOf)));
    return true;
  };
}
