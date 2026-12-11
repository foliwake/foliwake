// How git-markdown recognises and raises failures: the RepositoryFailure the engine's op.repository rejects
// with (its code, retryability and wait are passed on unchanged), and the coded Error the plugin throws
// itself, which the engine reads like any plugin exception.

/** A failure reported by op.repository (RepositoryFailure): an Error with a string `code` and a boolean `retryable`. */
export type RepositoryFailureLike = Error & { code: string; retryable: boolean; retryAfterMs?: number | null };

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const isRepositoryFailure = (error: unknown): error is RepositoryFailureLike =>
  error instanceof Error && isRecord(error) && typeof error.code === 'string' && typeof error.retryable === 'boolean';

/** The failure's wait before a retry (ms), when it gives a valid one, else null. */
export function retryAfterOf(error: unknown): number | null {
  if (!isRecord(error) || typeof error.retryAfterMs !== 'number') return null;
  const wait = error.retryAfterMs;
  return Number.isSafeInteger(wait) && wait >= 0 ? wait : null;
}

/** An Error the engine reads like a plugin exception (`code`, `retryable`, `retryAfterMs`). */
export function codedError(
  code: string,
  message: string,
  { retryable = false, retryAfterMs = null }: { retryable?: boolean; retryAfterMs?: number | null } = {},
): Error {
  return Object.assign(new Error(message), { name: 'GitMarkdownError', code, retryable, retryAfterMs });
}
