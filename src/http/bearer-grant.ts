// The grant of a request that carries a sign-in key as its bearer token, for the routes of files and media: which
// procedure a key of this class may call is asked first (key-classes.ts); what the grant allows on a site is core's.
import type { IncomingMessage } from 'node:http';

import { refusal } from '../core/errors.js';
import type { Grant } from '../core/grants.js';
import { sha256Hex } from '../shared/canonical.js';
import { bearerOf } from './wire.js';

export interface BearerGrants {
  grantOf(token: string): Grant | null;
  mayCall?(token: string, procedure: string): boolean;
}

/** The key of a request as limits count it: of one key, not of the account that has it; never the key itself. */
export const keyMarkOf = (req: IncomingMessage): string => sha256Hex(bearerOf(req) ?? '');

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
