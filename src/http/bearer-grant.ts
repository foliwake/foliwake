// The grant of a request that carries a sign-in key as its bearer token, for the routes of files and media: which
// procedure a key of this class may call is asked first (key-classes.ts); what the grant allows on a site is core's.
import type { IncomingMessage } from 'node:http';

import { refusal } from '../core/errors.js';
import type { Grant } from '../core/grants.js';
import { bearerOf } from './wire.js';

export interface BearerGrants {
  grantOf(token: string): Grant | null;
  mayCall?(token: string, procedure: string): boolean;
}

/** The grant, or the refusal thrown. */
export function bearerGrant(req: IncomingMessage, keys: BearerGrants, procedure: string): Grant {
  const token = bearerOf(req);
  if (token === null) throw refusal('UNAUTHORIZED', 'unauthorized', 'Send a sign-in key as a bearer token.');
  const grant = keys.grantOf(token);
  if (grant === null) {
    throw refusal('TOKEN_INVALID', 'unauthorized', 'The sign-in token is not valid, has expired or was revoked.');
  }
  if (!(keys.mayCall?.(token, procedure) ?? true)) {
    throw refusal('KEY_FORBIDS', 'forbidden', 'This sign-in key may not read or upload files; use the CLI.');
  }
  return grant;
}
