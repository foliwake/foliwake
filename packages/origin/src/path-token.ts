// The one check of a short-lived ES256 JWT that an application server signs for one path: signature, issuer, audience,
// times and path. What keeps the kinds of tokens apart is the audience: a service token opens a path
// (service-token.ts), a grant asks for a version of a page (reader-grant.ts). Neither works as the other, also when one
// key signs both.
import { type JWK, type JWTPayload, createLocalJWKSet, errors, jwtVerify } from 'jose';

export interface PathTokenOptions {
  /** The expected `iss`. */
  issuer: string;
  /** Public keys with `kid`; two during a rotation. */
  keys: JWK[];
  /** Longest accepted `exp - iat`. */
  maxLifetimeSeconds?: number;
  clockToleranceSeconds?: number;
}

export interface PathTokenClaim {
  audience: string;
  path: string;
}

/** Why a token is refused, in words that hold nothing of it. */
export type PathTokenProblem = 'form' | 'key' | 'signature' | 'issuer' | 'audience' | 'time' | 'path';

export type PathTokenResult = { payload: JWTPayload; problem: null } | { payload: null; problem: PathTokenProblem };

export type PathTokenVerifier = (token: string, claim: PathTokenClaim) => Promise<PathTokenResult>;

const CLAIM_PROBLEMS: Readonly<Record<string, PathTokenProblem>> = {
  iss: 'issuer',
  aud: 'audience',
  iat: 'time',
  nbf: 'time',
  exp: 'time',
  path: 'path',
};

const refused = (problem: PathTokenProblem): PathTokenResult => ({ payload: null, problem });

function problemOf(error: unknown): PathTokenProblem {
  if (error instanceof errors.JWTExpired) return 'time';
  if (error instanceof errors.JWTClaimValidationFailed) return CLAIM_PROBLEMS[error.claim] ?? 'form';
  if (error instanceof errors.JWSSignatureVerificationFailed) return 'signature';
  if (error instanceof errors.JWKSNoMatchingKey) return 'key';
  return 'form';
}

export function createPathTokenVerifier({
  issuer,
  keys,
  maxLifetimeSeconds = 120,
  clockToleranceSeconds = 5,
}: PathTokenOptions): PathTokenVerifier {
  if (keys.length === 0 || keys.some((key) => !key.kid)) {
    throw new TypeError('The keys of a token must be a non-empty list, each with a kid');
  }
  const keySet = createLocalJWKSet({ keys });
  const isInTime = ({ iat, exp }: JWTPayload): boolean => {
    if (typeof iat !== 'number' || typeof exp !== 'number') return false;
    const now = Date.now() / 1000;
    return exp - iat <= maxLifetimeSeconds && iat <= now + clockToleranceSeconds;
  };
  return async (token, { audience, path }) => {
    try {
      const { payload } = await jwtVerify(token, keySet, {
        algorithms: ['ES256'],
        issuer,
        audience,
        clockTolerance: clockToleranceSeconds,
        requiredClaims: ['iat', 'exp', 'path'],
      });
      if (!isInTime(payload)) return refused('time');
      return payload.path === path ? { payload, problem: null } : refused('path');
    } catch (error) {
      return refused(problemOf(error));
    }
  };
}
