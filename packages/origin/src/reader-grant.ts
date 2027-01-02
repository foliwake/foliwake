// Reader grants (docs/contracts/reader-access.md §7): an application server that has checked its own member signs a
// short JWT for one page and one right, and sends it in a header of its own. It names no person. Here it is read and
// checked; which version the page then has is decided in reader-access.ts.
//
// Anybody can send this header, so its size, its form and its key's name are looked at before any signature is.
import { type JWK, decodeProtectedHeader } from 'jose';

import { type PathTokenProblem, createPathTokenVerifier } from './path-token.js';

/** The longest grant that is read. */
export const MAX_GRANT_BYTES = 2048;

/** One JWT in its compact form. Node joins a repeated header with a comma, which is none of these characters. */
const COMPACT_JWT = /^[\w-]+\.[\w-]+\.[\w-]+$/;

export interface ReaderGrantOptions {
  /** The expected `iss`. */
  issuer: string;
  /** Public ES256 keys, each with a `kid`: parseServiceTokenKeys. */
  keys: JWK[];
}

/** Why a grant is refused. For the log only: whoever sent it is not told. */
export type GrantProblem = PathTokenProblem | 'right';

/** The right that a valid grant names, or what is wrong with it. */
export type GrantDecision = { right: string; problem: null } | { right: null; problem: GrantProblem };

/** Checks the value of the header for this request: `path` is the path as it was sent, without the query. */
export type ReaderGrantVerifier = (grant: unknown, asked: { site: string; path: string }) => Promise<GrantDecision>;

const refused = (problem: GrantProblem): GrantDecision => ({ right: null, problem });

const isOneGrant = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= MAX_GRANT_BYTES && COMPACT_JWT.test(value);

/** What the unsigned head of the grant already rules out. */
function headProblem(grant: string, kids: ReadonlySet<string>): GrantProblem | null {
  try {
    const { alg, kid } = decodeProtectedHeader(grant);
    const isListed = alg === 'ES256' && typeof kid === 'string' && kids.has(kid);
    return isListed ? null : 'key';
  } catch {
    return 'form';
  }
}

export function createReaderGrantVerifier({ issuer, keys }: ReaderGrantOptions): ReaderGrantVerifier {
  const verify = createPathTokenVerifier({ issuer, keys });
  const kids = new Set(keys.map(({ kid }) => String(kid)));
  return async (grant, { site, path }) => {
    if (!isOneGrant(grant)) return refused('form');
    const unsigned = headProblem(grant, kids);
    if (unsigned !== null) return refused(unsigned);
    const audience = `reader:live:${site}`;
    const { payload, problem } = await verify(grant, { audience, path });
    if (problem !== null) return refused(problem);
    // A list of audiences would let one token be a grant and a service token at once.
    if (payload.aud !== audience) return refused('audience');
    const { right } = payload;
    return typeof right === 'string' && right !== '' ? { right, problem: null } : refused('right');
  };
}
