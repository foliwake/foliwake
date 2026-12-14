// How the S3 adapter (s3.ts) reads a failure: the error codes of a transport error and its causes, whether they
// prove the request never left this process, a one-line description, and the S3 error code of an answer's body.

// Error codes that prove the request never left this process (no write applied).
export const NOT_SENT_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT',
  'ERR_INVALID_URL',
  'TEST_NOT_SENT', // test marker for an injected failure before send
]);

// Caught values are unknown; only these optional fields are read from them.
interface ErrorLike {
  code?: unknown;
  errors?: unknown;
  cause?: unknown;
  name?: unknown;
  message?: unknown;
}
export const asErrorLike = (value: unknown): ErrorLike | null =>
  value !== null && typeof value === 'object' ? (value as ErrorLike) : null;

export function errorCodes(error: unknown): string[] {
  const codes: string[] = [];
  let current = asErrorLike(error);
  for (let depth = 0; current && depth < 6; depth += 1) {
    if (current.code) codes.push(String(current.code));
    if (Array.isArray(current.errors))
      for (const inner of current.errors) if (asErrorLike(inner)?.code) codes.push(String(asErrorLike(inner)?.code));
    current = asErrorLike(current.cause);
  }
  return codes;
}

export function describeError(error: unknown): string {
  const codes = errorCodes(error);
  const like = asErrorLike(error);
  const name = like?.name ?? 'Error';
  return codes.length ? `${String(name)} (${codes.join(', ')})` : `${String(name)}: ${String(like?.message ?? error)}`;
}

export function s3ErrorCode(text: string | undefined): string | null {
  const match = /<Code>([^<]+)<\/Code>/.exec(text ?? '');
  return match?.[1] ?? null;
}
